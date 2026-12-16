// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowRight, Check, Copy, KeyRound, Plus, QrCode, RotateCcw, Timer, X, Zap } from "lucide-react";
import { toast } from "sonner";
import { copyText } from "@/lib/clipboard";
import { useHydrated } from "@/lib/use-hydrated";
import { QrDialog } from "../koza/QrCode";
import { useTransferGuard } from "../transition";
import { FileGlyph, FingerprintHover, PeerSpin, ScanSweep } from "./visuals";
import { ReceiversList } from "./ReceiversList";
import { type BoxFile, fmtEta, prettySize, shortLinkOf } from "./lib";
import {
  cancelRoomRequest, closeRoom, failureMessage, inspectLifetime, openRoom,
  passwordHint, requestKey, validRoomPassword, type LiveRoom,
} from "./room-api";
import { atRoomExpiry } from "./room-lifetime";
import { MAX_FILES } from "./transfer-integrity";
import { emptyView, receiving, SenderSession } from "./sender-session";

interface StagedItem {
  meta: BoxFile;
  file: File;
}

type Stage = "collect" | "creating" | "live" | "closing" | "close-error";

/** Fetch policy only after the sender selects files, without sending metadata.
 * A failed check must not silently substitute a hardcoded room lifetime. */
function OpenLine({ creating, invalidPassword, onOpen }: {
  creating: boolean;
  invalidPassword: boolean;
  onOpen: () => void;
}) {
  const [lifetime, setLifetime] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void inspectLifetime(controller.signal).then((label) => {
      if (!controller.signal.aborted) setLifetime(label);
    }).catch(() => {
      if (!controller.signal.aborted) setLifetime(null);
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <>
      <p role="status" id="box-lifetime" data-testid="box-lifetime" className="text-xs leading-relaxed text-[var(--kz-ash)]">
        {lifetime ? `This line expires ${lifetime} after opening. Transfers stop at expiry.`
          : lifetime === undefined ? "Checking how long this line will stay open…"
          : <>Could not check the room lifetime.{" "}
            <button type="button" className="underline" onClick={() => {
              setLifetime(undefined);
              setAttempt((n) => n + 1);
            }}>Try again</button></>}
      </p>
      <button
        onClick={onOpen}
        data-testid="box-create"
        aria-describedby="box-lifetime"
        disabled={creating || invalidPassword || !lifetime}
        className="kz-cta flex h-12 w-full cursor-pointer items-center justify-center gap-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Zap className="h-4 w-4" />
        {creating ? "Creating room…" : "Open line"}
        <ArrowRight className="h-4 w-4" />
      </button>
    </>
  );
}

export function TransferCard() {
  const hydrated = useHydrated();
  const canDirect = hydrated && typeof RTCPeerConnection === "function";
  const [staged, setStaged] = useState<StagedItem[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [stage, setStage] = useState<Stage>("collect");
  const [offer, setOffer] = useState<LiveRoom["room"] | null>(null);
  const [password, setPassword] = useState("");
  const [protect, setProtect] = useState(false);
  const [directOnly, setDirectOnly] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [view, setView] = useState(emptyView);
  const [linkCopied, setLinkCopied] = useState(false);
  const [errorReason, setErrorReason] = useState("");

  const inputRef = useRef<HTMLInputElement>(null);
  const session = useRef<SenderSession | null>(null);
  const generation = useRef(0);
  const busy = useRef(false);
  const creationKey = useRef("");
  const creationCancel = useRef("");
  const resetAfterClose = useRef(false);
  const copiedTimer = useRef<number | null>(null);
  const creating = stage === "creating";
  const live = stage === "live";
  const { rows, remaining } = view;
  const code = offer?.code ?? "";
  const fingerprint = offer?.fingerprint ?? "";
  const invite = shortLinkOf(code);
  const files = staged.map((item) => item.meta);
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  const deliveredCount = rows.filter((row) => row.status === "done").length;
  const activeCount = rows.filter(receiving).length;
  const anyActive = activeCount > 0;
  const invalidPassword = protect && !validRoomPassword(password);

  useTransferGuard(stage !== "collect", "Leave this page? Sharing will stop for everyone using this link.");

  useEffect(() => {
    if (!live || !offer) return;
    return atRoomExpiry(offer.deadline, () => {
      const current = session.current;
      if (!current || current.live.room !== offer || busy.current) return;
      current.dispose();
      session.current = null;
      setOffer(null);
      setView(emptyView);
      setStage("collect");
      setQrOpen(false);
      setLinkCopied(false);
      setErrorReason("This line expired. Open a new line to share these files again.");
    });
  }, [live, offer]);

  useEffect(() => {
    const leave = () => {
      generation.current++;
      busy.current = false;
      creationKey.current = "";
      const cancel = creationCancel.current;
      creationCancel.current = "";
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      const current = session.current;
      session.current = null;
      if (!current) {
        if (cancel) void cancelRoomRequest(cancel).catch(() => {
          // A disconnected tab cannot confirm cleanup. Room TTL still applies.
        });
        return;
      }
      current.dispose();
      void closeRoom(current.live.room.code, current.live.token).catch(() => {
        // Keepalive is best effort on page exit. The server still enforces expiry.
      });
    };
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setOffer(null);
      setStage("collect");
      setView(emptyView);
      setQrOpen(false);
      setLinkCopied(false);
      setPassword("");
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", restore);
      leave();
    };
  }, []);

  const changed = () => {
    creationKey.current = "";
    creationCancel.current = "";
    setErrorReason("");
  };

  const addFiles = (list: FileList | null) => {
    if (!list?.length || busy.current || session.current) return;
    const incoming = Array.from(list);
    const accepted = incoming.slice(0, MAX_FILES - staged.length);
    setSkipped(incoming.slice(accepted.length).map((file) => file.name));
    if (!accepted.length) return;
    changed();
    setStaged([...staged, ...accepted.map((file) => ({
      file,
      meta: { id: requestKey(), name: file.name, size: file.size, type: file.type || "application/octet-stream" },
    }))]);
    toast.success(`${accepted.length} file${accepted.length === 1 ? "" : "s"} staged`);
  };

  const removeStagedFile = (id: string) => {
    if (busy.current || session.current) return;
    changed();
    setStaged(staged.filter((item) => item.meta.id !== id));
  };

  const startTransfer = async () => {
    if (busy.current || session.current || !staged.length || invalidPassword) return;
    busy.current = true;
    const id = ++generation.current;
    setStage("creating");
    setErrorReason("");
    try {
      // Reuse the key if a response was lost and the selection has not changed.
      creationKey.current ||= requestKey();
      creationCancel.current ||= requestKey();
      const created = await openRoom(staged.map((item) => item.file), protect ? password : null,
        directOnly, creationKey.current, creationCancel.current);
      if (id !== generation.current) {
        await closeRoom(created.room.code, created.token);
        return;
      }
      const current = new SenderSession(created, setView);
      session.current = current;
      creationKey.current = "";
      creationCancel.current = "";
      setOffer(created.room);
      setStage("live");
      setPassword("");
      current.connect();
    } catch (error) {
      if (generation.current !== id) return;
      setErrorReason(failureMessage(error));
      setStage("collect");
    } finally {
      if (generation.current === id) busy.current = false;
    }
  };

  const closeLine = async (reset: boolean) => {
    const current = session.current;
    if (!current || busy.current) return;
    const count = current.activeCount;
    if (count && !window.confirm(`Close this line? ${count} active transfer${count === 1 ? "" : "s"} will stop.`)) return;
    busy.current = true;
    resetAfterClose.current = reset;
    current.dispose();
    setStage("closing");
    setQrOpen(false);
    setErrorReason("");
    try {
      await closeRoom(current.live.room.code, current.live.token);
      if (session.current !== current) return;
      session.current = null;
      setView(emptyView);
      setOffer(null);
      setStage("collect");
      setLinkCopied(false);
      setSkipped([]);
      if (reset) {
        setStaged([]);
        setProtect(false);
        setDirectOnly(false);
      }
      toast.success("Line closed");
    } catch (error) {
      if (session.current !== current) return;
      setErrorReason(failureMessage(error));
      setStage("close-error");
    } finally {
      if (!session.current || session.current === current) busy.current = false;
    }
  };

  const copyInvite = async () => {
    const id = generation.current;
    if (!(await copyText(invite)) || id !== generation.current || !session.current) return;
    setLinkCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setLinkCopied(false), 1600);
  };

  return (
    <div className="kz-edge w-full max-w-xl" id="transfer">
      {/* stage strip */}
      <div className="flex items-center justify-between border-b border-[var(--kz-hairline)] px-5 py-3">
        <span className="kz-mono text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]">
          {stage === "collect" && "01 · stage files"}
          {live && (anyActive ? "03 · sending" : "02 · line open")}
          {creating && "02 · creating room"}
          {stage === "closing" && "Closing room…"}
          {stage === "close-error" && "Closure not confirmed"}
        </span>

        <span className="flex items-center gap-3">
          {live && fingerprint && <FingerprintHover fingerprint={fingerprint} />}
          {live && (
            <span className="kz-mono flex items-center gap-1.5 text-[11px] text-[var(--kz-smoke)]">
              <Timer className="h-3.5 w-3.5" />
              {fmtEta(remaining)} left
            </span>
          )}
        </span>
      </div>

      {/* ── COLLECT / READY ─────────────────────────────────────── */}
      {(stage === "collect" || creating) && (
        <fieldset className="min-w-0 p-5 sm:p-6" disabled={creating} aria-busy={creating}>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!creating) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              addFiles(e.dataTransfer.files);
            }}
            onClick={() => { if (!creating) inputRef.current?.click(); }}
            onKeyDown={(e) => {
              if (!creating && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                inputRef.current?.click();
              }
            }}
            role="button"
            tabIndex={creating ? -1 : 0}
            aria-disabled={creating}
            aria-label="Drop files here or press Enter to browse"
            className={`kz-inset relative flex cursor-pointer flex-col items-center justify-center border border-dashed border-[var(--kz-hairline-strong)] px-6 py-9 text-center transition-colors duration-150 ${
              dragging
                ? "!border-[var(--kz-coral)] bg-[rgba(255,99,99,0.06)]"
                : "hover:bg-white/[0.05]"
            }`}
          >
            <div
              className={`mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--kz-hairline)] bg-white/[0.04] transition-transform duration-150 ${
                dragging ? "scale-110" : ""
              }`}
              aria-hidden="true"
            >
              <Zap className="h-5 w-5 text-[var(--kz-coral)]" />
            </div>
            <p className="text-[16px] font-medium text-[var(--kz-mist)]">Drop files here</p>
            <p className="kz-mono mt-1 text-[12px] text-[var(--kz-smoke)]">
              or press to browse · up to {MAX_FILES} files per transfer
            </p>
            <input
              ref={inputRef}
              data-testid="box-files"
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = "";
              }}
              aria-hidden="true"
              tabIndex={-1}
            />
          </div>

          {skipped.length > 0 && (
            <p className="mt-3 break-words text-sm text-amber-200" role="alert">
              Limit: {MAX_FILES} files. Not added: {skipped.join(", ")}. Send these in a separate transfer.
            </p>
          )}
          {/* Staged files list */}
          {files.length > 0 && (
            <ul className="mt-4 space-y-2" aria-label="Staged files">
              <AnimatePresence initial={false}>
                {files.map((f) => (
                  <motion.li
                    key={f.id}
                    layout
                    initial={{ opacity: 0, y: -4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18 }}
                    className="kz-inset flex items-center gap-3 px-3 py-2.5"
                  >
                    <FileGlyph name={f.name} />
                    <div className="min-w-0 flex-1">
                      <p className="kz-mono truncate text-[13px] text-[var(--kz-mist)]">
                        {f.name}
                      </p>
                      <p className="kz-mono mt-0.5 text-[11px] text-[var(--kz-smoke)]">
                        {prettySize(f.size)}
                      </p>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        removeStagedFile(f.id);
                      }}
                      className="kz-ghost-btn shrink-0 cursor-pointer rounded-lg p-1.5"
                      aria-label={`Remove ${f.name}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          )}

          {/* Password + Open Line CTA */}
          {files.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25 }}
              className="mt-5 space-y-4"
            >
              <label className="flex items-center gap-2 text-sm text-[var(--kz-mist)]">
                <input type="checkbox" data-testid="box-password-toggle" checked={protect}
                  onChange={(e) => { changed(); setPassword(""); setProtect(e.target.checked); }} />
                Protect the room with a password
              </label>
              {protect && (
                <div>
                  <div className="kz-inset flex items-center gap-2.5 px-3.5 py-3">
                    <KeyRound className="h-4 w-4 shrink-0 text-[var(--kz-coral)]" />
                    <input data-testid="box-password" value={password}
                      onChange={(e) => { changed(); setPassword(e.target.value); }} type="password"
                      placeholder="Room password" aria-label="Room password" required
                      aria-invalid={invalidPassword} aria-describedby="box-password-hint" autoComplete="new-password"
                      className="kz-mono w-full min-w-0 bg-transparent text-[13px] text-[var(--kz-mist)] outline-none placeholder:text-[var(--kz-smoke)]" />
                  </div>
                  <p id="box-password-hint" className="mt-2 text-xs text-[var(--kz-ash)]">
                    {passwordHint} Share the password separately.
                  </p>
                </div>
              )}
              <label className="flex items-center gap-2 text-sm text-[var(--kz-mist)]">
                <input type="checkbox" checked={directOnly} disabled={!canDirect} data-testid="box-direct-only"
                  aria-describedby="box-sender-transport-note"
                  onChange={(e) => { changed(); setDirectOnly(e.target.checked); }} />
                Direct connections only
              </label>
              <p id="box-sender-transport-note" className="text-xs leading-relaxed text-[var(--kz-ash)]">
                {hydrated && !canDirect ? "This browser does not support WebRTC. File data can only travel by relay."
                  : directOnly
                  ? "File data will not use relays. If a direct connection is unavailable, the transfer will stop."
                  : "By opening this line you allow file data to pass through a relay while a direct connection is unavailable."}
                {" "}The service receives file names and sizes to create the offer.
              </p>
              {errorReason && <p role="alert" className="text-sm text-[var(--kz-coral)]">{errorReason}</p>}
              <OpenLine creating={creating} invalidPassword={invalidPassword} onOpen={startTransfer} />
            </motion.div>
          )}
        </fieldset>
      )}

      {/* ── LINE OPEN: link + every friend who joined ───────────── */}
      {live && (
        <div className="p-5 sm:p-6">
          <div className="kz-inset flex items-center justify-between gap-2 p-2 pl-3.5">
            <button
              onClick={copyInvite}
              className="kz-mono flex min-w-0 flex-1 cursor-pointer items-baseline text-left text-[15px] font-medium tracking-tight"
              title="Click to copy link"
            >
              <span className="min-w-0 truncate text-[var(--kz-ash)]">{invite.replace(/^https?:\/\//, "").slice(0, -code.length)}</span>
              <span className="shrink-0 select-all text-[var(--kz-coral)]" data-testid="box-code">{code}</span>
            </button>
            <div className="flex shrink-0 items-center gap-1">
              <button
                onClick={() => setQrOpen(true)}
                className="kz-ghost-btn flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-[var(--kz-ash)] hover:bg-white/[0.06] hover:text-[var(--kz-mist)]"
                aria-label="Show QR code"
                title="QR code"
              >
                <QrCode className="h-4 w-4" />
              </button>
              <button
                onClick={copyInvite}
                className="kz-cta flex h-9 cursor-pointer items-center gap-1.5 rounded-[9px] px-3.5 text-[12.5px]"
              >
                {linkCopied ? (
                  <>
                    <Check className="h-3.5 w-3.5" strokeWidth={2.5} /> Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" /> Copy
                  </>
                )}
              </button>
            </div>
          </div>

          {offer && (
            <p className="mt-3 text-xs leading-relaxed text-[var(--kz-ash)]">
              Keep this tab open. Expires <time dateTime={new Date(offer.expiresAt).toISOString()}>{new Date(offer.expiresAt).toLocaleString()}</time>.
              {" "}{offer.directOnly ? "Direct only." : "Relay allowed."}{offer.protected && " Password required."}
            </p>
          )}
          {view.lobby !== "ready" && (
            <div className="mt-3 text-sm text-[var(--kz-ash)]" role="status">
              {view.lobby === "offline" ? (
                <>
                  <p>{view.reason || "The lobby is offline."} Existing transfers may continue.</p>
                  <button className="kz-neutral-btn mt-2 flex items-center gap-2 p-2" onClick={() => session.current?.connect()}>
                    <RotateCcw className="h-4 w-4" /> Reconnect this line
                  </button>
                </>
              ) : view.lobby === "retrying" ? "Reconnecting…" : "Connecting to the lobby…"}
            </div>
          )}

          <div className="mt-4">
            <AnimatePresence mode="wait" initial={false}>
              {rows.length === 0 ? view.lobby === "ready" && (
                <motion.div
                  key="scan"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.24 }}
                  className="kz-inset flex flex-col items-center px-4 py-6 text-center"
                >
                  <div className="flex items-center gap-2.5">
                    <PeerSpin />
                    <p className="text-[14px] font-medium text-[var(--kz-mist)]">
                      Looking for peers
                    </p>
                  </div>
                  <div className="mt-3.5">
                    <ScanSweep />
                  </div>
                </motion.div>
              ) : (
                <motion.div
                  key="list"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.24 }}
                >
                  <ReceiversList rows={rows} total={totalBytes} />
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--kz-hairline)] pt-3">
            <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">
              {files.length} file{files.length > 1 ? "s" : ""} · {prettySize(totalBytes)}
              {rows.length > 0 &&
                ` · ${deliveredCount} verified${activeCount ? ` · ${activeCount} active` : ""}`}
            </span>
            <button
              onClick={() => void closeLine(false)}
              data-testid="box-close"
              className="kz-mono flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] text-[var(--kz-ash)] transition-colors hover:bg-white/[0.05] hover:text-[var(--kz-coral)]"
            >
              <X className="h-3.5 w-3.5" />
              Close line
            </button>
          </div>

          {/* once someone has the files, offer a fresh start (closes this line) */}
          <AnimatePresence initial={false}>
            {deliveredCount > 0 && !anyActive && (
              <motion.div
                key="new"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.26, ease: [0.32, 0.72, 0, 1] }}
                className="overflow-hidden"
              >
                <button
                  onClick={() => void closeLine(true)}
                  className="kz-neutral-btn mt-3 flex h-12 w-full cursor-pointer items-center justify-center gap-2 text-sm"
                >
                  <Plus className="h-4 w-4" /> New transfer
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {stage === "closing" && (
        <p role="status" className="p-5 text-sm text-[var(--kz-ash)]">Sharing stopped. Confirming closure…</p>
      )}
      {stage === "close-error" && (
        <div className="p-5">
          <p role="alert" className="text-sm leading-relaxed">
            Sharing stopped on this device, but the room may still be listed until it expires. {errorReason}
          </p>
          <button onClick={() => void closeLine(resetAfterClose.current)}
            data-testid="box-retry-close" className="kz-neutral-btn mt-4 flex w-full items-center justify-center gap-2 p-3 text-sm">
            <RotateCcw className="h-4 w-4" /> Retry closing
          </button>
        </div>
      )}
      {qrOpen && code && <QrDialog value={invite} room onClose={() => setQrOpen(false)} />}
    </div>
  );
}
