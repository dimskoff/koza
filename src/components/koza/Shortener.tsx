// SPDX-License-Identifier: MPL-2.0
"use client";

import { RulesModal } from "./RuleEditor";
import { toApiRules, type RuleDraft } from "./rules";
import { getSite } from "@/lib/site";
import { useHydrated } from "@/lib/use-hydrated";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ArrowRight,
  ArrowUpRight,
  AtSign,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  QrCode,
  Sparkles,
  X,
  Waypoints,
} from "lucide-react";
import { toast } from "sonner";
import { Kbd } from "@/components/ui/kbd";
import { QrDialog } from "./QrCode";
import { copyText } from "@/lib/clipboard";
import contract from "../../../server/contract.json";
import { RuleError, validateLink } from "../../../server/link-contract";
import {
  type KozaLink,
  saveLink,
  shortUrlOf,
  slugError,
} from "./lib";

type Phase = "idle" | "working" | "done";

export function Shortener() {
  const hydrated = useHydrated();
  const [destination, setDestination] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [slug, setSlug] = useState("");
  const [passwordOn, setPasswordOn] = useState(false);
  const [password, setPassword] = useState("");
  const [rememberProtected, setRememberProtected] = useState(false);
  const [rules, setRules] = useState<RuleDraft[]>([]);
  const [rulesOpen, setRulesOpen] = useState(false);
  const closeRules = useCallback(() => setRulesOpen(false), []);
  const [showPassword, setShowPassword] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<KozaLink | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const copiedTimer = useRef<number | null>(null);

  const submitting = useRef(false);
  const attempt = useRef<string | null>(null);
  const [conflict, setConflict] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const slugTrimmed = slug.trim().toLowerCase();
  const baseError = slugError(slugTrimmed);
  const slugStatus = baseError || (slugTrimmed && slugTrimmed === conflict ? "This name is in use" : "");
  const hasRulePassword = rules.some((rule) => rule.action === "password");

  // A retry after an interrupted request refers to the same creation, never a new slug.
  // Discard the key on edits without caching a second copy of the password.
  useEffect(() => { attempt.current = null; }, [destination, slug, password, passwordOn, rules]);

  const shorten = useCallback(async () => {
    if (phase !== "idle" || submitting.current || document.querySelector("dialog[open]")) return;
    if (slugTrimmed && baseError) {
      setAdvancedOpen(true);
      toast.error("Pick another name for the link");
      return;
    }
    const pw = passwordOn ? password.trim() : "";
    if (passwordOn && (pw.length < contract.minPasswordLength || hasRulePassword)) {
      setPasswordError(hasRulePassword
        ? "Choose either a link password or a password rule, not both."
        : `Enter at least ${contract.minPasswordLength} characters or remove password protection.`);
      setAdvancedOpen(true);
      return;
    }

    // Validate the same payload the API receives. Send the original text,
    // not its percent-encoded form: the input limit applies before encoding.
    const input = {
      url: destination.trim(),
      ...(slugTrimmed ? { slug: slugTrimmed } : {}),
      requirePassword: passwordOn,
      ...(passwordOn ? { password: pw } : {}),
      ...(rules.length ? { rules: toApiRules(rules) } : {}),
    };
    let normalized: string;
    try {
      normalized = validateLink(input).url;
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      toast.error("Check the link", { description: error.message });
      return;
    }

    submitting.current = true;
    setPhase("working");
    let data: {
      link?: {
        slug: string;
        url: string | null;
        password?: boolean;
        clicks?: number;
        rules?: number;
        created_at?: string;
      };
      error?: string;
    } | null = null;
    try {
      attempt.current ??= crypto.randomUUID();
      const r = await fetch("/api/v1/shorten", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...input, idempotencyKey: attempt.current }),
        signal: AbortSignal.timeout(10_000),
      });
      data = await r.json().catch(() => null);
      if (r.status === 409 && slugTrimmed) {
        setConflict(slugTrimmed);
        setAdvancedOpen(true);
        setPhase("idle");
        toast.error("That name is in use. Choose a different slug.");
        return;
      }
      if (!r.ok || !data?.link || !data.link.slug || slugError(data.link.slug)) {
        toast.error("Could not shorten that link", {
          description: data?.error ?? "the koza api didn't answer — try again in a moment",
        });
        setPhase("idle");
        return;
      }
      if (rules.length && data.link.rules !== rules.length) {
        toast.error("The server did not confirm these rules. The link was not copied or saved.");
        setPhase("idle");
        return;
      }
      if (passwordOn && data.link.password !== true) {
        setAdvancedOpen(true);
        setPasswordError("The server did not confirm protection. This link may be public. It was not copied or saved.");
        setPhase("idle");
        return;
      }
    } catch {
      toast.error("Could not shorten that link", {
        description: "network trouble — try again in a moment",
      });
      setPhase("idle");
      return;
    } finally {
      submitting.current = false;
    }

    attempt.current = null;
    const createdAt = Date.parse(data.link.created_at ?? "") || Date.now();
    const link: KozaLink = {
      id: `${data.link.slug}:${createdAt}`,
      slug: data.link.slug,
      url: data.link.url || normalized,
      locked: data.link.password === true,
      rules: Boolean(data.link.rules),
      clicks: data.link.clicks ?? 0,
      createdAt,
    };
    saveLink(link, rememberProtected);
    setRememberProtected(false);
    setPassword("");
    setPasswordOn(false);
    setPasswordError("");
    setShowPassword(false);
    setRules([]);
    setResult(link);
    setAdvancedOpen(false);
    setPhase("done");

    try {
      await navigator.clipboard.writeText(shortUrlOf(link.slug));
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 2000);
      toast.success("Link copied", {
        description: shortUrlOf(link.slug),
      });
    } catch {
      toast.success("Link created", {
        description: shortUrlOf(link.slug),
      });
    }
  }, [phase, destination, slugTrimmed, baseError, hasRulePassword, passwordOn, password, rules, rememberProtected]);

  const reset = () => {
    setResult(null);
    setRememberProtected(false);
    setShowPassword(false);
    setPasswordError("");
    setConflict("");
    setQrOpen(false);
    attempt.current = null;
    setDestination("");
    setSlug("");
    setPassword("");
    setPasswordOn(false);
    setRules([]);
    setAdvancedOpen(false);
    setPhase("idle");
    setCopied(false);
    window.setTimeout(() => inputRef.current?.focus(), 60);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      const target = e.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (e.key === "/" && !typing) {
        e.preventDefault();
        if (phase === "done") {
          reset();
        } else {
          inputRef.current?.focus();
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void shorten();
        return;
      }
      /* Enter anywhere on the page jumps into the link field, so the flow is
         just: Enter → paste → Enter. Buttons/links keep their own Enter. */
      const interactive =
        target && (target.tagName === "BUTTON" || target.tagName === "A" || target.tagName === "SELECT");
      if (e.key === "Enter" && !typing && !interactive && !e.altKey && !e.shiftKey && !e.repeat) {
        if (phase === "idle") {
          e.preventDefault();
          inputRef.current?.focus();
        } else if (phase === "done") {
          e.preventDefault();
          reset();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shorten, phase]);

  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const openResult = () => {
    if (!result) return;
    window.open(shortUrlOf(result.slug), "_blank", "noopener,noreferrer");
  };

  const copyLink = async () => {
    if (!result || !(await copyText(shortUrlOf(result.slug)))) return;
    setCopied(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(false), 1800);
    toast.success("Link copied");
  };

  const reduceMotion = useReducedMotion();
  const working = phase === "working";
  const isDone = phase === "done" && result !== null;

  return (
    <div className="relative mx-auto w-full max-w-2xl">
      <fieldset disabled={!hydrated || working} aria-busy={!hydrated || working} className="kz-edge relative min-w-0 overflow-hidden pb-2.5 transition-shadow duration-300">
        {isDone && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="pointer-events-none absolute inset-x-0 top-0 h-px"
            style={{
              background:
                "linear-gradient(90deg, transparent, rgba(255,99,99,0.85), transparent)",
            }}
            aria-hidden="true"
          />
        )}

        {/* ── Main bar: morphs smoothly between URL input and short link ── */}
        <div className="relative flex min-h-[56px] items-center gap-2 border-b border-[var(--kz-hairline)] bg-white/[0.02] p-2 pl-4 transition-colors focus-within:bg-white/[0.04]">
          <AnimatePresence mode="wait" initial={false}>
            {!isDone ? (
              <motion.div
                key="input-mode"
                exit={{ opacity: 0, y: -8, scale: 0.99 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                className="flex w-full items-center gap-2"
              >
                <input
                  ref={inputRef}
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey) void shorten();
                  }}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Paste a link..."
                  aria-label="Destination URL to shorten"
                  className="kz-mono h-10 w-full min-w-0 flex-1 bg-transparent text-[15px] text-[var(--kz-mist)] outline-none placeholder:text-[var(--kz-smoke)]"
                />
                {destination && (
                  <button
                    onClick={reset}
                    className="kz-ghost-btn shrink-0 rounded-lg p-1.5"
                    aria-label="Clear input"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
                <motion.button
                  onClick={() => void shorten()}
                  disabled={working}
                  whileHover={working ? undefined : { scale: 1.02 }}
                  whileTap={working ? undefined : { scale: 0.95 }}
                  transition={{ type: "spring", stiffness: 520, damping: 24 }}
                  className="kz-cta relative flex h-10 shrink-0 cursor-pointer items-center justify-center gap-1.5 overflow-hidden rounded-[9px] px-4 text-[13px] disabled:cursor-not-allowed disabled:opacity-80"
                >
                  {working && !reduceMotion && (
                    <span className="pointer-events-none absolute inset-0" aria-hidden="true">
                      <motion.span
                        className="absolute inset-y-0 w-1/2"
                        style={{
                          background:
                            "linear-gradient(100deg, transparent, rgba(255,255,255,0.45), transparent)",
                        }}
                        initial={{ x: "-120%" }}
                        animate={{ x: "340%" }}
                        transition={{ duration: 0.85, repeat: Infinity, ease: "linear" }}
                      />
                    </span>
                  )}
                  {working ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Shortening…
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" />
                      Shorten link
                    </>
                  )}
                </motion.button>
              </motion.div>
            ) : (
              <motion.div
                key="result-mode"
                initial={{ opacity: 0, y: 12, scale: 0.98, filter: "blur(4px)" }}
                animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
                exit={{ opacity: 0, y: 10, filter: "blur(4px)" }}
                transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                className="flex w-full min-w-0 flex-col items-stretch justify-between gap-2 sm:flex-row sm:items-center"
              >
                {/* Clickable short link inside the input bar */}
                <button
                  onClick={copyLink}
                  className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                  title="Click to copy short link"
                >
                  {result.locked && (
                    <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--kz-coral)]" />
                  )}
                  <span className="kz-mono flex min-w-0 flex-1 flex-wrap items-baseline text-[14px] font-medium tracking-tight sm:text-[16px]">
                    <span className="max-w-full truncate text-[var(--kz-ash)]">{getSite().host}/</span>
                    <span className="min-w-0 select-all break-all text-[var(--kz-coral)]">
                      {result.slug.split("").map((ch, i) => (
                        <motion.span
                          key={`${result.id}-${i}`}
                          className="inline-block"
                          initial={{ y: 8, opacity: 0 }}
                          animate={{ y: 0, opacity: 1 }}
                          transition={{
                            delay: 0.03 + i * 0.02,
                            type: "spring",
                            stiffness: 480,
                            damping: 26,
                          }}
                        >
                          {ch}
                        </motion.span>
                      ))}
                    </span>
                  </span>
                </button>

                {/* Calm, clean inline actions */}
                <div className="flex shrink-0 items-center justify-end gap-1">
                  <button
                    onClick={() => setQrOpen(true)}
                    className="kz-ghost-btn flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-[var(--kz-ash)] hover:bg-white/[0.06] hover:text-[var(--kz-mist)]"
                    aria-label="Show QR code"
                    title="QR code"
                  >
                    <QrCode className="h-4 w-4" />
                  </button>
                  <button
                    onClick={openResult}
                    className="kz-ghost-btn flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-[var(--kz-ash)] hover:bg-white/[0.06] hover:text-[var(--kz-mist)]"
                    aria-label="Open short link"
                    title="Open link"
                  >
                    <ArrowUpRight className="h-4 w-4" />
                  </button>
                  <button
                    onClick={copyLink}
                    className="kz-cta ml-1 flex h-9 cursor-pointer items-center gap-1.5 rounded-[9px] px-3.5 text-[12.5px]"
                    aria-live="polite"
                  >
                    {copied ? (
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
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Bottom bar inside the card: Advanced options OR destination + New link */}
        <div className="flex items-center justify-between px-4 pb-0.5 pt-2.5">
          {!isDone ? (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={() => setAdvancedOpen((v) => !v)}
                  aria-expanded={advancedOpen}
                  className="kz-mono flex cursor-pointer items-center gap-2 text-xs text-[var(--kz-ash)] transition-colors hover:text-[var(--kz-mist)]"
                >
                  <AtSign className="h-3.5 w-3.5" />
                  Advanced options
                  {passwordOn && <Lock className="h-3 w-3 text-[var(--kz-coral)]" aria-label="Password protection selected" />}
                  <span
                    className={`text-[10px] transition-transform duration-200 ${advancedOpen ? "rotate-180" : ""}`}
                    aria-hidden="true"
                  >
                    ▾
                  </span>
                </button>
                <span className="h-3 w-px bg-[var(--kz-hairline-strong)]" aria-hidden="true" />
                {/* link rules live in their own modal — the card stays small */}
                <button
                  onClick={() => setRulesOpen(true)}
                  className="kz-mono flex cursor-pointer items-center gap-1.5 text-xs text-[var(--kz-ash)] transition-colors hover:text-[var(--kz-mist)]"
                  title="Route, block or warn visitors by device, country, VPN…"
                >
                  <Waypoints className={`h-3.5 w-3.5 ${rules.length ? "text-[var(--kz-coral)]" : ""}`} />
                  Rules
                  {rules.length > 0 && (
                    <span className="rounded-full bg-[rgba(255,99,99,0.16)] px-1.5 text-[10px] leading-4 text-[var(--kz-coral)]">
                      {rules.length}
                    </span>
                  )}
                </button>
              </div>
              <span className="kz-mono hidden items-center gap-1.5 text-[11px] text-[var(--kz-smoke)] md:inline-flex">
                <Kbd>Enter ↵</Kbd> to shorten
              </span>
            </>
          ) : (
            <div className="flex w-full items-center justify-between gap-3">
              <button
                onClick={openResult}
                className="group flex min-w-0 items-center gap-2 text-left"
                title="Open destination"
              >
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--kz-smoke)] transition-colors group-hover:text-[var(--kz-coral)]" />
                <span className="kz-mono truncate text-[12px] text-[var(--kz-smoke)] transition-colors group-hover:text-[var(--kz-ash)]">
                  {result.url}
                </span>
              </button>
              <button
                onClick={reset}
                className="kz-mono flex shrink-0 cursor-pointer items-center gap-1 text-[11.5px] text-[var(--kz-ash)] transition-colors hover:text-[var(--kz-mist)]"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--kz-coral)]" />
                New link
              </button>
            </div>
          )}
        </div>

        {/* Advanced options — unfold inside the same card */}
        <AnimatePresence initial={false}>
          {advancedOpen && !isDone && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.25, ease: [0.32, 0.72, 0, 1] }}
              className="overflow-hidden"
            >
              <div className="grid grid-cols-1 gap-3 px-4 pb-3 pt-2.5 sm:grid-cols-2">
                {/* Custom slug */}
                <div>
                  <label
                    htmlFor="kz-slug"
                    className="kz-mono mb-1.5 block text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]"
                  >
                    Custom slug
                  </label>
                  <div className="kz-inset flex items-center gap-1 px-3 py-2.5">
                    <span
                      className="kz-mono max-w-[50%] shrink-0 truncate text-[13px] text-[var(--kz-smoke)]"
                      aria-hidden="true"
                    >
                      {getSite().host}/
                    </span>
                    <input
                      id="kz-slug"
                      value={slug}
                      onChange={(e) => {
                        setSlug(e.target.value.toLowerCase());
                        setConflict("");
                      }}
                      placeholder="my-link"
                      maxLength={32}
                      spellCheck={false}
                      autoComplete="off"
                      className="kz-mono w-full min-w-0 bg-transparent text-[13px] text-[var(--kz-mist)] outline-none placeholder:text-[var(--kz-smoke)]"
                      aria-invalid={Boolean(slugStatus)}
                      aria-describedby={slugTrimmed ? "kz-slug-status" : undefined}
                    />
                  </div>
                  {slugTrimmed && (
                    <p
                      id="kz-slug-status"
                      role="status"
                      className={`kz-mono mt-1.5 text-[11px] ${slugStatus ? "text-[var(--kz-coral)]" : "text-[var(--kz-ash)]"}`}
                    >
                      {slugStatus || "Format accepted. Availability checked on creation."}
                    </p>
                  )}
                </div>
                {/* Password */}
                <div>
                  <span className="kz-mono mb-1.5 block text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]">
                    Password protection
                  </span>
                  {passwordOn ? (
                    <div className="kz-inset flex items-center gap-2 px-3 py-2.5">
                      <input
                        value={password}
                        required
                        autoComplete="new-password"
                        aria-invalid={Boolean(passwordError)}
                        aria-describedby={passwordError ? "kz-password-error" : undefined}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          setPasswordError("");
                        }}
                        type={showPassword ? "text" : "password"}
                        placeholder={`min ${contract.minPasswordLength} characters`}
                        aria-label="Link password"
                        className="kz-mono w-full min-w-0 bg-transparent text-[13px] text-[var(--kz-mist)] outline-none placeholder:text-[var(--kz-smoke)]"
                      />
                      <button
                        onClick={() => setShowPassword((v) => !v)}
                        className="kz-mono shrink-0 cursor-pointer text-[10px] uppercase tracking-wider text-[var(--kz-ash)] hover:text-[var(--kz-mist)]"
                        aria-pressed={showPassword}
                      >
                        {showPassword ? "Hide" : "Show"}
                      </button>
                      <button
                        onClick={() => {
                          setShowPassword(false);
                          setPasswordError("");
                          setRememberProtected(false);
                          setPasswordOn(false);
                          setPassword("");
                        }}
                        className="kz-ghost-btn shrink-0 rounded-md p-1"
                        aria-label="Remove password"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => {
                        setShowPassword(false);
                        setPasswordError(hasRulePassword ? "Remove the password rule before protecting the whole link." : "");
                        setPasswordOn(true);
                      }}
                      className="kz-inset flex w-full cursor-pointer items-center gap-2 px-3 py-2.5 text-left text-[13px] text-[var(--kz-smoke)] transition-colors hover:text-[var(--kz-ash)]"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--kz-coral)]" />
                      Protect with a password
                    </button>
                  )}
                  {passwordError && <p role="alert" id="kz-password-error" className="mt-1.5 text-xs text-[var(--kz-coral)]">{passwordError}</p>}
                </div>
                {(passwordOn || rules.length > 0) && (
                  <label className="flex items-start gap-2 text-xs text-[var(--kz-ash)] sm:col-span-2">
                    <input
                      type="checkbox"
                      className="mt-0.5 shrink-0"
                      checked={rememberProtected}
                      onChange={(event) => setRememberProtected(event.target.checked)}
                    />
                    Remember this protected destination in this browser’s link history
                  </label>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </fieldset>

      <RulesModal
        open={rulesOpen}
        onClose={closeRules}
        rules={rules}
        globalPassword={passwordOn}
        onChange={(next) => {
          setRules(next);
          setPasswordError("");
          if (!next.length && !passwordOn) setRememberProtected(false);
        }}
      />

      {qrOpen && result && <QrDialog value={shortUrlOf(result.slug)} onClose={() => setQrOpen(false)} />}
    </div>
  );
}
