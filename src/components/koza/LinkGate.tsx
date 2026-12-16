// SPDX-License-Identifier: MPL-2.0
"use client";

import { getSite } from "@/lib/site";
import { useHydrated } from "@/lib/use-hydrated";
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowRight, Ban, Check, Info, KeyRound, Loader2, Lock, Plus, X } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { copyText } from "@/lib/clipboard";
import { KozaFooter, KozaNav } from "./Sections";
import { hostOf, isWebUrl, normalizeUrl } from "./lib";

/* what the server decided for this visitor (see POST /links/{slug}/resolve) */
type Unavailable = { type: "unavailable"; status: number; retryAfter?: number };

export type LinkDecision =
  | { type: "redirect"; url: string }
  | { type: "password"; token: string; wrong?: boolean }
  | { type: "notice"; text: string; token: string }
  | { type: "block"; text?: string }
  | { type: "missing" }
  | Unavailable;

const accent = "bg-gradient-to-r from-[var(--kz-coral)] to-[#ffb0a6] bg-clip-text text-transparent";

const HEADLINE = {
  missing: ["Link not", "found"],
  password: ["Protected", "link"],
  notice: ["Before you", "go"],
  block: ["Access", "restricted"],
  redirect: ["Open", "destination"],
  unavailable: ["Link check", "unavailable"],
};

function reason(problem: Unavailable): string {
  if (problem.status === 429) return "Too many requests. Please wait before trying again.";
  if (problem.status === 408 || problem.status === 504) return "The link check timed out.";
  if (problem.status === 410) return "This visit expired. Reopen the link to start over.";
  if (problem.status === 0) return "Connection unavailable. Check your network.";
  if (problem.status === 400 || problem.status === 414) return "This request was not accepted. Check the URL and its parameters.";
  return "The link service could not complete this check.";
}

export function LinkGate({
  slug,
  initial,
  query = "",
  referrer = "",
  visitId,
}: {
  slug: string;
  initial: LinkDecision;
  query?: string;
  referrer?: string;
  visitId?: string;
}) {
  const hydrated = useHydrated();
  const cleanSlug = slug.trim().toLowerCase();
  const [decision, setDecision] = useState(initial);
  const [problem, setProblem] = useState<Unavailable | null>(initial.type === "unavailable" ? initial : null);
  const [pw, setPw] = useState("");
  const [pwWrong, setPwWrong] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [wait, setWait] = useState(initial.type === "unavailable" ? initial.retryAfter ?? 0 : 0);
  const inputRef = useRef<HTMLInputElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!hydrated || document.activeElement !== document.body) return;
    if (decision.type === "password") inputRef.current?.focus();
    else if (decision.type === "notice") continueRef.current?.focus();
  }, [decision.type, hydrated]);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (wait <= 0) return;
    const t = window.setTimeout(() => setWait((remaining) => remaining - 1), 1000);
    return () => window.clearTimeout(t);
  }, [wait]);

  const resolve = async () => {
    if (active.current || wait > 0) return;
    if (decision.type === "password" && !pw.trim()) return;
    if ((decision.type === "password" || decision.type === "notice") && !decision.token) {
      setProblem({ type: "unavailable", status: 410 });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setUnlocking(true);
    setPwWrong(false);
    setProblem(null);
    const body = decision.type === "password"
      ? { token: decision.token, password: pw.trim() }
      : decision.type === "notice"
        ? { token: decision.token, confirm: true }
        : { visitId, query, referrer };
    try {
      const r = await fetch(`/api/v1/links/${encodeURIComponent(cleanSlug)}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (r.status === 404) {
        setPw("");
        setDecision({ type: "missing" });
        return;
      }
      if (!r.ok) {
        setProblem({ type: "unavailable", status: r.status });
        setWait(Math.max(0, Math.ceil(Number(r.headers.get("retry-after")) || 0)));
        return;
      }
      const next = ((await r.json()) as { decision: LinkDecision }).decision;
      if (!next || !(next.type in HEADLINE)) throw new Error("Missing decision");
      setDecision(next);
      setPw("");
      if (next.type === "password" && next.wrong) {
        setPwWrong(true);
        inputRef.current?.focus();
      } else if (next.type === "redirect" && isWebUrl(next.url)) {
        window.location.replace(next.url);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setProblem({ type: "unavailable", status: error instanceof Error && error.name === "TimeoutError" ? 408 : 0 });
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setUnlocking(false);
    }
  };

  const [h1, h2] = HEADLINE[decision.type];
  const targetUrl = decision.type === "redirect" ? normalizeUrl(decision.url, true) : null;

  return (
    <div className="kz-root flex min-h-dvh flex-col">
      <KozaNav />
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-8">
        <h1 className="text-balance text-center text-3xl font-medium tracking-[-0.02em] text-[var(--kz-mist)] sm:text-4xl">
          {h1} <span className={accent}>{h2}</span>.
        </h1>

        <div className="mt-8 w-full max-w-xl">
          {problem && (
            <div className="kz-inset mb-4 space-y-3 p-4 text-sm">
              <p role="alert">{reason(problem)}{problem.status > 0 ? ` (${problem.status})` : ""}</p>
              {problem.status === 410 ? (
                <button className="kz-neutral-btn px-4 py-2" onClick={() => window.location.reload()}>Reopen link</button>
              ) : decision.type === "unavailable" && (
                <button disabled={!hydrated || unlocking || wait > 0} onClick={() => void resolve()} className="kz-neutral-btn px-4 py-2">
                  Try again
                </button>
              )}
              {wait > 0 && <p>Retry in {wait}s</p>}
            </div>
          )}
          <AnimatePresence mode="wait" initial={false}>
            {/* ── PASSWORD ─────────────────────────────────────── */}
            {decision.type === "password" && (
              <motion.div
                key="locked"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
              >
                <motion.div
                  animate={pwWrong ? { x: [0, -8, 8, -6, 6, -2, 0] } : { x: 0 }}
                  transition={{ duration: 0.4 }}
                  className="kz-edge relative overflow-hidden pb-2.5"
                  style={
                    pwWrong
                      ? { boxShadow: "0 0 0 1px rgba(255,99,99,0.55), 0 12px 36px rgba(0,0,0,0.45)" }
                      : undefined
                  }
                >
                  <div className="relative flex min-h-[56px] items-center gap-2.5 border-b border-[var(--kz-hairline)] bg-white/[0.02] p-2 pl-4 transition-colors focus-within:bg-white/[0.04]">
                    <KeyRound className="h-4 w-4 shrink-0 text-[var(--kz-coral)]" />
                    <input
                      ref={inputRef}
                      value={pw}
                      onChange={(e) => {
                        setPw(e.target.value);
                        setPwWrong(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) void resolve();
                      }}
                      type="password"
                      placeholder="Enter password..."
                      aria-label="Link password"
                      aria-invalid={pwWrong}
                      disabled={!hydrated}
                      autoComplete="off"
                      className="kz-mono h-10 w-full min-w-0 flex-1 bg-transparent text-[15px] text-[var(--kz-mist)] outline-none placeholder:text-[var(--kz-smoke)]"
                    />
                    {pw && (
                      <button
                        type="button"
                        onClick={() => {
                          setPw("");
                          setPwWrong(false);
                          inputRef.current?.focus();
                        }}
                        className="kz-ghost-btn shrink-0 rounded-lg p-1.5"
                        aria-label="Clear password"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void resolve()}
                      disabled={!hydrated || !pw.trim() || unlocking || wait > 0 || problem?.status === 410}
                      className="kz-cta flex h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] px-4 text-[13px] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {unlocking ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Unlocking…
                        </>
                      ) : (
                        <>
                          Unlock
                          <ArrowRight className="h-3.5 w-3.5" />
                        </>
                      )}
                    </button>
                  </div>
                  <div className="flex items-center justify-between px-4 pb-0.5 pt-2.5">
                    {pwWrong ? (
                      <span role="alert" className="kz-mono text-[11.5px] text-[var(--kz-coral)]">
                        Wrong password — try again
                      </span>
                    ) : (
                      <span className="kz-mono flex items-center gap-1.5 text-[11.5px] text-[var(--kz-smoke)]">
                        <Lock className="h-3 w-3 text-[var(--kz-coral)]" />
                        {getSite().host}/<span className="text-[var(--kz-ash)]">{cleanSlug}</span>
                      </span>
                    )}
                    <span className="kz-mono hidden items-center gap-1.5 text-[11px] text-[var(--kz-smoke)] sm:inline-flex">
                      <Kbd>Enter ↵</Kbd> to unlock
                    </span>
                  </div>
                </motion.div>
              </motion.div>
            )}

            {/* ── NOTICE: the owner's message, then Continue ───── */}
            {decision.type === "notice" && (
              <motion.div
                key="notice"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                className="kz-edge overflow-hidden"
              >
                <div className="flex gap-3 px-5 py-5">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--kz-hairline)] bg-white/[0.04]">
                    <Info className="h-4 w-4 text-[var(--kz-coral)]" />
                  </span>
                  <p className="min-w-0 whitespace-pre-wrap break-words text-[14.5px] leading-relaxed text-[var(--kz-mist)]">
                    {decision.text}
                  </p>
                </div>
                <div className="flex items-center justify-between gap-3 border-t border-[var(--kz-hairline)] bg-white/[0.02] p-2 pl-4">
                  <span className="kz-mono min-w-0 truncate text-[11.5px] text-[var(--kz-smoke)]">
                    Continue only if you trust this link.
                  </span>
                  <button
                    type="button"
                    ref={continueRef}
                    onClick={() => void resolve()}
                    disabled={!hydrated || unlocking || wait > 0 || problem?.status === 410}
                    className="kz-cta flex h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-[9px] px-4 text-[13px]"
                  >
                    Continue <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </motion.div>
            )}

            {/* ── BLOCKED ──────────────────────────────────────── */}
            {decision.type === "block" && (
              <motion.div
                key="blocked"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                className="kz-edge overflow-hidden pb-2.5"
              >
                <div className="flex min-h-[56px] items-center gap-3 border-b border-[var(--kz-hairline)] bg-white/[0.02] px-4 py-3">
                  <Ban className="h-4 w-4 shrink-0 text-[var(--kz-coral)]" />
                  <p className="min-w-0 whitespace-pre-wrap break-words text-[14px] text-[var(--kz-mist)]">
                    {decision.text || "This link isn't available to you."}
                  </p>
                </div>
                <div className="flex items-center justify-between px-4 pb-0.5 pt-2.5">
                  <span className="kz-mono text-[11.5px] text-[var(--kz-smoke)]">
                    {getSite().host}/<span className="text-[var(--kz-ash)]">{cleanSlug}</span>
                  </span>
                  <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">blocked by the link owner</span>
                </div>
              </motion.div>
            )}

            {decision.type === "redirect" && (
              <div key="destination" className="kz-edge space-y-4 p-5">
                {targetUrl ? (
                  <>
                    <h2 className="font-medium">
                      {isWebUrl(targetUrl) ? "Website" : "External application"}: {hostOf(targetUrl)}
                    </h2>
                    <p className="kz-mono select-all break-all text-xs text-[var(--kz-ash)]">{targetUrl}</p>
                    <div className="flex flex-wrap gap-2">
                      <a className="kz-cta flex items-center gap-2 px-4 py-2 text-sm" href={targetUrl} rel="noreferrer">
                        {isWebUrl(targetUrl) ? "Open website" : "Open app"} <ArrowRight className="h-4 w-4" />
                      </a>
                      <button
                        type="button"
                        className="kz-neutral-btn flex items-center gap-2 px-4 py-2 text-sm"
                        onClick={async () => setCopied(await copyText(targetUrl))}
                        aria-live="polite"
                      >
                        {copied && <Check className="h-4 w-4" />} {copied ? "Copied" : "Copy destination"}
                      </button>
                    </div>
                  </>
                ) : <p role="alert">This destination cannot be opened.</p>}
              </div>
            )}

            {/* ── 404 ──────────────────────────────────────────── */}
            {decision.type === "missing" && (
              <motion.div
                key="missing"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                className="kz-edge overflow-hidden pb-2.5"
              >
                <div className="flex min-h-[56px] items-center justify-between gap-3 border-b border-[var(--kz-hairline)] bg-white/[0.02] p-2 pl-4">
                  <p className="kz-mono min-w-0 truncate text-[15px]">
                    <span className="text-[var(--kz-smoke)]">{getSite().host}/</span>
                    <span className="text-[var(--kz-coral)]">{cleanSlug}</span>
                  </p>
                  <a
                    href={getSite().baseUrl}
                    className="kz-cta flex h-10 shrink-0 items-center gap-1.5 rounded-[9px] px-4 text-[13px]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New link
                  </a>
                </div>
                <div className="flex items-center justify-between px-4 pb-0.5 pt-2.5">
                  <span className="kz-mono text-[11.5px] text-[var(--kz-smoke)]">
                    This short link does not exist or was removed
                  </span>
                  <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">404</span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </main>
      <KozaFooter />
    </div>
  );
}
