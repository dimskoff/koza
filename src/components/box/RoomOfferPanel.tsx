// SPDX-License-Identifier: MPL-2.0
"use client";

import { useState } from "react";
import { useHydrated } from "@/lib/use-hydrated";
import { ArrowRight, KeyRound, Lock, RotateCcw, X } from "lucide-react";
import { FileGlyph } from "./visuals";
import { prettySize } from "./lib";
import { isPreviewable } from "./PhotoGallery";
import type { ReceiverSession, ReceiverView, StorageChoice } from "./receiver-session";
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
  const [choice, setChoice] = useState<StorageChoice | null>(null);
  const selected = choice ?? (single && !isPreviewable(offer.files[0].name) ? "download" : "review");
  const unlocking = view.stage === "unlocking";

  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-medium text-[var(--kz-mist)]">
          {offer.fileCount} file{offer.fileCount === 1 ? "" : "s"} · {prettySize(offer.totalBytes)}
        </p>
        <p className="mt-1 text-xs text-[var(--kz-ash)]">
          Expires <time dateTime={new Date(offer.expiresAt).toISOString()}>{new Date(offer.expiresAt).toLocaleString()}</time>.
          {" "}Transfers stop at expiry.
        </p>
      </div>
      {offer.files.length > 0 && (
        <ul className="kz-inset divide-y divide-[var(--kz-hairline)]" aria-label="Incoming files">
          {offer.files.map((file, i) => (
            <li key={i} className="flex items-center gap-3 px-3.5 py-3">
              <FileGlyph name={file.name} />
              <p className="kz-mono min-w-0 flex-1 break-all text-[13px] text-[var(--kz-mist)]">{file.name}</p>
              <p className="kz-mono shrink-0 text-[11.5px] text-[var(--kz-smoke)]">{prettySize(file.size)}</p>
            </li>
          ))}
        </ul>
      )}
      {offer.directOnly && hydrated && !canDirect ? (
        <p role="alert" className="text-sm text-[var(--kz-ash)]">
          This room requires a direct WebRTC connection. Open it in a browser with WebRTC support. No file data was relayed.
        </p>
      ) : offer.reserved || !offer.online ? (
        <div className="space-y-3">
          <p role="status" className="text-sm text-[var(--kz-ash)]">
            {offer.reserved ? "No files have been offered in this room."
              : view.waiting ? "Waiting for the sender to come online. Checking for up to 30 seconds…"
              : "The sender is offline. Ask them to reopen this line, then check again."}
          </p>
          <button className="kz-neutral-btn flex h-11 w-full items-center justify-center gap-2 text-sm"
            onClick={view.waiting ? session.cancel : session.probe}>
            {view.waiting ? <X className="h-4 w-4" /> : <RotateCcw className="h-4 w-4" />}
            {view.waiting ? "Cancel" : "Check again"}
          </button>
        </div>
      ) : offer.locked ? (
        <form className="space-y-3" onSubmit={(event) => {
          event.preventDefault();
          session.unlock(password);
          setPassword("");
        }}>
          <p className="flex items-center gap-2 text-sm text-[var(--kz-ash)]">
            <Lock className="h-4 w-4 shrink-0" /> Unlock to review the file names before receiving.
          </p>
          <div className="kz-inset flex flex-wrap items-center gap-2 p-2 pl-3.5">
            <KeyRound className="h-4 w-4 shrink-0 text-[var(--kz-coral)]" />
            <input data-testid="box-password" value={password} type="password" autoComplete="off"
              aria-label="Room password" placeholder="Password" disabled={unlocking}
              onChange={(e) => setPassword(e.target.value)}
              className="kz-mono h-9 min-w-24 flex-1 bg-transparent text-[13px] text-[var(--kz-mist)] placeholder:text-[var(--kz-smoke)]" />
            <button type="submit" data-testid="box-unlock" disabled={!password.trim() || unlocking}
              className="kz-cta flex h-9 shrink-0 items-center rounded-[9px] px-4 text-sm disabled:cursor-not-allowed disabled:opacity-60">
              {unlocking ? "Unlocking…" : "Unlock"}
            </button>
          </div>
          {view.error && <p role="alert" className="text-sm text-[var(--kz-coral)]">{view.error}</p>}
        </form>
      ) : (
        <>
          <label className="flex items-center gap-2 text-sm text-[var(--kz-mist)]">
            <input type="checkbox" checked={directOnly} disabled={offer.directOnly || !canDirect} data-testid="box-direct-only"
              aria-describedby="box-receiver-transport-note"
              onChange={(e) => setDirectOnly(e.target.checked)} />
            Direct connections only
          </label>
          <p id="box-receiver-transport-note" className="text-xs leading-relaxed text-[var(--kz-ash)]">
            {hydrated && !canDirect ? "This browser does not support WebRTC. File data can only travel by relay."
              : directOnly ? "No relay for file data. The transfer will stop if no direct route is available."
              : "By receiving you allow a relay to carry file data while a direct route is unavailable."}
          </p>
          {single && (
            <label className="block text-xs text-[var(--kz-ash)]">
              How to receive
              <select value={selected} onChange={(e) => setChoice(e.target.value as StorageChoice)}
                data-testid="box-storage" className="kz-inset mt-2 block h-11 w-full px-3 text-sm text-[var(--kz-mist)] [color-scheme:dark]">
                <option value="download">Request a browser download</option>
                <option value="review">Review here, then save</option>
                {view.canWrite && <option value="disk">Write directly to a chosen file</option>}
              </select>
            </label>
          )}
          <p className="text-xs leading-relaxed text-[var(--kz-ash)]">
            {selected === "disk"
              ? "Choose a destination first. The browser commits the file after its SHA-256 checksum matches."
              : <>{!single && "Save individually or as one ZIP after receipt. "}
                This tab will hold {prettySize(offer.totalBytes)} until you release the files. Large transfers may exceed browser storage.
                {single && view.canWrite && " For large files, choose direct writing."}</>}
          </p>
          <button data-testid="box-receive" onClick={() => void session.start(selected, directOnly)}
            className="kz-cta flex h-12 w-full cursor-pointer items-center justify-center gap-2 text-sm">
            {selected === "disk" ? "Choose destination & receive" : single ? "Receive file" : "Receive files"}
            <ArrowRight className="h-4 w-4" />
          </button>
        </>
      )}
    </div>
  );
}
