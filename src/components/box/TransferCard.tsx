// SPDX-License-Identifier: MPL-2.0
"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ArrowRight, Check, Copy, Eye, EyeOff, KeyRound, Plus, QrCode, Radio,
  RotateCcw, Timer, X,
} from "lucide-react";
import { toast } from "sonner";
import { copyText } from "@/lib/clipboard";
import { useHydrated } from "@/lib/use-hydrated";
import { QrDialog } from "../koza/QrCode";
import { useTransferGuard } from "../transition";
import { Headline } from "../Headline";
import { boxSwitchClass, FileGlyph, FingerprintHover, PeerSpin } from "./visuals";
import styles from "./Sender.module.css";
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
      <p role="status" id="box-lifetime" data-testid="box-lifetime" className="flex items-start gap-2 text-[13px] leading-5 text-[var(--kz-ash)]">
        <Timer aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>{lifetime ? `Expires ${lifetime} after opening. Transfers stop at expiry.`
          : lifetime === undefined ? "Checking how long this line will stay open…"
          : <>Could not check the room lifetime.{" "}
            <button type="button" className="underline" onClick={() => {
              setLifetime(undefined);
              setAttempt((n) => n + 1);
            }}>Try again</button></>}</span>
      </p>
      <button
        onClick={onOpen}
        data-testid="box-create"
        aria-describedby="box-lifetime"
        disabled={creating || invalidPassword || !lifetime}
        className="kz-cta mt-4 flex h-12 w-full cursor-pointer items-center justify-center gap-2 text-[15px] disabled:cursor-not-allowed disabled:opacity-60"
      >
        {creating ? "Creating room…" : "Open line"}
        <ArrowRight aria-hidden className="size-4" />
      </button>
    </>
  );
}

function PasswordInput({ password, invalid, onChange }: {
  password: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="pb-3">
      <div className="kz-inset flex items-center gap-2 pl-3">
        <input data-testid="box-password" value={password}
          onChange={(e) => onChange(e.target.value)} type={shown ? "text" : "password"}
          placeholder="Room password" aria-label="Room password" required
          aria-invalid={invalid} aria-describedby="box-password-hint" autoComplete="new-password"
          className="h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-[var(--kz-smoke)]" />
        <button type="button" className="kz-ghost-btn grid size-11 shrink-0 cursor-pointer place-items-center"
          onClick={() => setShown(!shown)} aria-label={shown ? "Hide password" : "Show password"}>
          {shown ? <EyeOff className="size-[18px]" /> : <Eye className="size-[18px]" />}
        </button>
      </div>
      <p id="box-password-hint" className="mt-2 text-[13px] leading-5 text-[var(--kz-ash)]">
        {passwordHint} Share the password separately.
      </p>
    </div>
  );
}

/** Browsers report a dropped folder as an unreadable file. */
function droppedFiles({ items, files }: DataTransfer) {
  const accepted: File[] = [];
  let folders = 0;
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++;
    else {
      const file = item.getAsFile();
      if (file) accepted.push(file);
    }
  }
  return { folders, files: accepted.length || folders ? accepted : Array.from(files) };
}

/** A small, local folder mark. The two sheets lift when the drop target is active. */
function DropMark() {
  return (
    <svg viewBox="0 0 124 90" fill="none" aria-hidden className={styles.mark}>
      <defs>
        <linearGradient id="folder-face" x1="62" y1="31" x2="62" y2="83" gradientUnits="userSpaceOnUse">
          <stop stopColor="#ff9d8b" />
          <stop offset="1" stopColor="var(--kz-coral)" />
        </linearGradient>
      </defs>
      <path d="M17 29a7 7 0 0 1 7-7h23l8 7h45a7 7 0 0 1 7 7v38H17Z" fill="#bf514a" />
      <g className={styles.sheets}>
        <g transform="rotate(-12 55 42)">
          <rect x="30" y="12" width="46" height="57" rx="5" fill="#dfd5d3" />
          <path d="M38 22h28M38 28h23M38 34h17" stroke="#998f8c" strokeWidth="2" strokeLinecap="round" />
        </g>
        <g transform="rotate(10 75 37)">
          <rect x="54" y="7" width="42" height="56" rx="5" fill="#fff9f5" />
          <rect x="59" y="12" width="32" height="26" rx="2" fill="#ffdad1" />
          <circle cx="67" cy="19" r="3.5" fill="#fd826f" />
          <path d="M59 34l9-10 5 5 7-11 11 12v8H59Z" fill="#b14e48" />
        </g>
      </g>
      <path d="M13 44a7 7 0 0 1 7-8h84a7 7 0 0 1 7 8l-5 32a8 8 0 0 1-8 7H26a8 8 0 0 1-8-7Z"
        fill="url(#folder-face)" stroke="#ffb5a5" strokeWidth="1.25" />
      <path d="M62 68V50m-8 8 8-8 8 8" stroke="#7d302b" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function TransferCard({ receiveForm }: { receiveForm: ReactNode }) {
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
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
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
      setCopied(null);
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
      setCopied(null);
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

  const addFiles = (incoming: File[]) => {
    if (!incoming.length || busy.current || session.current) return;
    const accepted = incoming.slice(0, MAX_FILES - staged.length);
    setSkipped(incoming.slice(accepted.length).map((file) => file.name));
    if (!accepted.length) return;
    changed();
    setStaged([...staged, ...accepted.map((file) => ({
      file,
      meta: { id: requestKey(), name: file.name, size: file.size, type: file.type || "application/octet-stream" },
    }))]);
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
      setCopied(null);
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

  const copyInvite = async (target: "code" | "link") => {
    const id = generation.current;
    if (!(await copyText(target === "link" ? invite : code)) || id !== generation.current || !session.current) return;
    setCopied(target);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(null), 1600);
  };

  const collecting = stage === "collect" || creating;
  const empty = files.length === 0;
  const fileSummary = `${files.length} file${files.length === 1 ? "" : "s"} · ${prettySize(totalBytes)}`;
  const heading = stage === "closing" ? "Closing room…"
    : stage === "close-error" ? "Closure not confirmed"
    : anyActive ? "Sending files."
    : rows.length && rows.every((r) => r.status === "done") ? "Transfer complete."
    : view.lobby === "ready" ? "Your link is ready."
    : "Your transfer.";

  return (
    <>
      {collecting ? <Headline product="box" /> : (
        <h1 className="text-center text-[28px] leading-tight font-semibold tracking-tight sm:text-[32px]">
          {heading}
        </h1>
      )}
      <div className="kz-edge mt-8 w-full" id="transfer">
        {collecting && (
          <fieldset
            className={`min-w-0 rounded-[inherit] ${dragging ? styles.dragging : ""}`}
            disabled={creating}
            aria-busy={creating}
            onDragOver={(event) => {
              event.preventDefault();
              if (!creating && event.dataTransfer.types.includes("Files")) setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                setDragging(false);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              const dropped = droppedFiles(event.dataTransfer);
              if (dropped.folders && !creating) toast.error("Folders can’t be sent. Add the files inside or a ZIP archive.");
              addFiles(dropped.files);
            }}
          >
            <span className="sr-only" role="status">{!empty && `Selected: ${fileSummary}`}</span>
            <input ref={inputRef} data-testid="box-files" type="file" multiple hidden
              onChange={(event) => {
                addFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }} />
            {empty ? (
              <button type="button" className={styles.drop}
                aria-label="Drop files here or press Enter to browse. Choose files"
                onClick={() => inputRef.current?.click()}>
                <DropMark />
                <span className="mt-3 text-xl font-semibold tracking-tight sm:text-[22px]">
                  {dragging ? "Release to add files" : "Drop files here"}
                </span>
                <span className="mt-1 text-sm text-[var(--kz-ash)]">Up to {MAX_FILES} files per transfer</span>
                <span className="kz-cta mt-5 flex min-h-11 items-center gap-2 px-5 text-[15px]">
                  <Plus className="size-[18px]" aria-hidden /> Choose files
                </span>
              </button>
            ) : (
              <div className="p-4 sm:px-6 sm:py-5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[15px] font-semibold sm:text-base">{fileSummary}</h2>
                  <button type="button"
                    className="kz-ghost-btn flex h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 px-2.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60"
                    aria-label="Drop files here or press Enter to browse. Add files"
                    disabled={files.length >= MAX_FILES}
                    onClick={() => inputRef.current?.click()}>
                    <Plus className="size-4" aria-hidden />
                    {files.length >= MAX_FILES ? "Limit reached" : "Add files"}
                  </button>
                </div>
                {skipped.length > 0 && (
                  <p className="my-2 text-sm text-amber-200 [overflow-wrap:anywhere]" role="alert">
                    Limit: {MAX_FILES} files. Not added: {skipped.join(", ")}. Send these in a separate transfer.
                  </p>
                )}
                <ul className="kz-scroll max-h-52 divide-y divide-[var(--kz-hairline)] overflow-y-auto"
                  aria-label="Staged files">
                  {files.map((f) => (
                    <li key={f.id} className="flex min-w-0 items-center gap-3 py-2">
                      <FileGlyph name={f.name} />
                      <div className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-3">
                        <p title={f.name} className="min-w-0 flex-1 truncate text-sm font-medium" dir="auto">
                          {f.name}
                        </p>
                        <p className="shrink-0 text-[13px] text-[var(--kz-smoke)] tabular-nums">
                          {prettySize(f.size)}
                        </p>
                      </div>
                      <button type="button" onClick={() => removeStagedFile(f.id)}
                        className="kz-ghost-btn grid size-11 shrink-0 cursor-pointer place-items-center"
                        aria-label={`Remove ${f.name}`}>
                        <X className="size-[18px]" aria-hidden />
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="mt-2 border-y border-[var(--kz-hairline)] pt-1 pb-4">
                  <label className="flex min-h-12 cursor-pointer items-center gap-3 text-[15px] font-medium">
                    <KeyRound className="size-[18px] shrink-0 text-[var(--kz-ash)]" aria-hidden />
                    <span className="flex-1">Protect with a password</span>
                    <input type="checkbox" className={boxSwitchClass} data-testid="box-password-toggle" checked={protect}
                      onChange={(e) => { changed(); setPassword(""); setProtect(e.target.checked); }} />
                  </label>
                  {protect && (
                    <PasswordInput password={password} invalid={invalidPassword}
                      onChange={(value) => { changed(); setPassword(value); }} />
                  )}
                  <label className="flex min-h-12 cursor-pointer items-center gap-3 text-[15px] font-medium">
                    <Radio className="size-[18px] shrink-0 text-[var(--kz-ash)]" aria-hidden />
                    <span className="flex-1">Direct connections only</span>
                    <input type="checkbox" className={boxSwitchClass} checked={directOnly}
                      disabled={!canDirect} data-testid="box-direct-only"
                      aria-describedby="box-sender-transport-note"
                      onChange={(e) => { changed(); setDirectOnly(e.target.checked); }} />
                  </label>
                  <p id="box-sender-transport-note" className="text-[13px] leading-5 text-[var(--kz-ash)] sm:pl-[30px]">
                    {hydrated && !canDirect ? "This browser does not support WebRTC. File data can only travel by relay."
                      : directOnly
                      ? "No relay. If a direct connection fails, the transfer stops."
                      : "Opening this line allows a relay to carry files if a direct connection fails."}
                    {" "}Koza receives file names and sizes to create the offer.
                  </p>
                </div>
                {errorReason && <p role="alert" className="mt-3 text-sm text-[var(--kz-coral)]">{errorReason}</p>}
                <div className="pt-4">
                  <OpenLine creating={creating} invalidPassword={invalidPassword} onOpen={startTransfer} />
                </div>
              </div>
            )}
          </fieldset>
        )}
        {collecting && empty && receiveForm}

        {live && offer && (
          <div className="p-3 sm:p-4">
            <div className="kz-inset flex min-h-12 items-center gap-1 p-1">
              <p className="flex min-w-0 flex-1 items-baseline pl-2 text-[13px] min-[375px]:text-sm sm:pl-3 sm:text-[15px]" title={invite}>
                <span className="truncate">{invite.replace(/^https?:\/\//, "").slice(0, -(code.length + "/r/".length))}</span>
                <span className="shrink-0">/r/</span>
                <span className="kz-mono shrink-0 font-semibold text-[var(--kz-coral)]" data-testid="box-code">{code}</span>
              </p>
              <button type="button" onClick={() => setQrOpen(true)}
                className="kz-ghost-btn grid size-11 shrink-0 cursor-pointer place-items-center"
                aria-label="Show QR code" aria-haspopup="dialog" title="QR code">
                <QrCode className="size-[18px]" aria-hidden />
              </button>
              <button type="button" onClick={() => void copyInvite("link")}
                className="kz-cta flex size-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 text-sm min-[375px]:w-20"
                aria-label="Copy link" title="Copy link">
                {copied === "link" ? <Check aria-hidden className="size-4" /> : <Copy aria-hidden className="size-4" />}
                <span className="hidden min-[375px]:inline">{copied === "link" ? "Copied" : "Copy"}</span>
              </button>
              <span role="status" className="sr-only">
                {copied === "code" ? "Room code copied" : copied === "link" ? "Link copied" : ""}
              </span>
            </div>

            <div className="mt-1 flex min-h-11 items-center gap-x-2">
              <button onClick={() => void copyInvite("code")} type="button"
                className="kz-ghost-btn inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 px-2 text-[13px] font-medium"
                aria-label={`Copy room code ${code}`} title="Copy room code">
                {copied === "code"
                  ? <Check className="size-3.5 text-emerald-400" aria-hidden />
                  : <Copy className="size-3.5" aria-hidden />}
                Code
              </button>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] leading-[18px] text-[var(--kz-ash)]">
                <time dateTime={new Date(offer.expiresAt).toISOString()} title={new Date(offer.expiresAt).toLocaleString()}
                  className="whitespace-nowrap tabular-nums">
                  {fmtEta(remaining)} left
                </time>
                <span className="whitespace-nowrap sm:before:mr-2 sm:before:content-['·']">
                  {offer.directOnly ? "Direct only" : "Relay allowed"}
                </span>
                {offer.protected && (
                  <span className="inline-flex items-center gap-1 whitespace-nowrap" title="Password required">
                    <KeyRound className="size-3.5" aria-hidden />
                    <span className="sr-only sm:not-sr-only">Password required</span>
                  </span>
                )}
              </div>
              {fingerprint && <FingerprintHover fingerprint={fingerprint} />}
            </div>

            {view.lobby !== "ready" && (
              <div className="mt-1 border-t border-[var(--kz-hairline)] px-1 py-2 text-sm text-[var(--kz-ash)]" role="status">
                {view.lobby === "offline" ? (
                  <>
                    <p>{view.reason || "The lobby is offline."} Existing transfers may continue.</p>
                    <button className="kz-neutral-btn mt-2 flex min-h-11 cursor-pointer items-center gap-2 px-4" onClick={() => session.current?.connect()}>
                      <RotateCcw className="size-4" aria-hidden /> Reconnect this line
                    </button>
                  </>
                ) : view.lobby === "retrying" ? "Reconnecting…" : "Connecting to the lobby…"}
              </div>
            )}

            <div className="mt-1 border-t border-[var(--kz-hairline)]">
              {rows.length > 0 && <ReceiversList rows={rows} total={totalBytes} />}
              {view.lobby === "ready" && !rows.length ? (
                <div role="status" className="flex items-start gap-1.5 px-1 pt-2 text-[13px] leading-5 text-[var(--kz-ash)]">
                  <span className="mt-0.5 shrink-0"><PeerSpin size={14} /></span>
                  <p>
                    <span className="font-medium text-[var(--kz-mist)]">Looking for peers</span>
                    {" · "}Keep this tab open.
                  </p>
                </div>
              ) : <p className="px-1 pt-2 text-[13px] text-[var(--kz-ash)]">Keep this tab open.</p>}
              <div className="flex min-h-11 items-center justify-between gap-2 px-1">
                <p className="min-w-0 text-[13px] leading-5 text-[var(--kz-ash)]">
                  {fileSummary}
                  {rows.length > 0 && ` · ${deliveredCount} verified${activeCount ? ` · ${activeCount} active` : ""}`}
                </p>
                <button type="button" onClick={() => void closeLine(false)} data-testid="box-close"
                  className="flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-[var(--kz-coral)] hover:bg-white/5">
                  <X className="size-4" aria-hidden /> Close line
                </button>
              </div>
            </div>
            {deliveredCount > 0 && !anyActive && (
              <button type="button" onClick={() => void closeLine(true)}
                className="kz-neutral-btn mt-3 flex h-12 w-full cursor-pointer items-center justify-center gap-2 text-sm">
                <Plus className="size-4" aria-hidden /> New transfer
              </button>
            )}
          </div>
        )}

        {stage === "closing" && (
          <p role="status" className="p-6 text-[15px] text-[var(--kz-ash)]">Sharing stopped. Confirming closure…</p>
        )}
        {stage === "close-error" && (
          <div className="p-5">
            <p role="alert" className="text-[15px] leading-relaxed">
              Sharing stopped on this device, but the room may still be listed until it expires. {errorReason}
            </p>
            <button type="button" onClick={() => void closeLine(resetAfterClose.current)}
              data-testid="box-retry-close" className="kz-neutral-btn mt-4 flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 p-3 text-sm">
              <RotateCcw className="size-4" aria-hidden /> Retry closing
            </button>
          </div>
        )}
        {qrOpen && code && <QrDialog value={invite} room onClose={() => setQrOpen(false)} />}
      </div>
    </>
  );
}
