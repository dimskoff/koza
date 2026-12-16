// SPDX-License-Identifier: MPL-2.0
"use client";

import { RulesModal } from "./RuleEditor";
import { toApiRules, type RuleDraft } from "./rules";
import { getSite } from "@/lib/site";
import { useHydrated } from "@/lib/use-hydrated";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  QrCode,
  Link2,
  SlidersHorizontal,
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

  const working = phase === "working";
  const isDone = phase === "done" && result !== null;

  return (
    <div className="relative w-full">
      <fieldset
        disabled={!hydrated || working}
        aria-busy={!hydrated || working}
        aria-label="Shorten a link"
        className="kz-edge min-w-0 px-3 pt-3 pb-1.5 sm:px-4 sm:pt-4 sm:pb-2"
      >
        {isDone ? (
          <div className="animate-in fade-in duration-200">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center">
              <button
                type="button"
                onClick={copyLink}
                className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-1 text-left"
                title="Click to copy short link"
              >
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--kz-ember)] text-[var(--kz-coral)]">
                  {result.locked ? <Lock className="size-5" aria-label="Protected" /> : <Link2 className="size-5" aria-hidden="true" />}
                </span>
                <span className="min-w-0 text-lg font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-xl">
                  <span>{getSite().host}/</span><span className="select-all text-[var(--kz-coral)]">{result.slug}</span>
                </span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => setQrOpen(true)}
                  className="kz-ghost-btn grid size-11 cursor-pointer place-items-center"
                  aria-label="Show QR code"
                  title="QR code"
                >
                  <QrCode className="size-[18px]" />
                </button>
                <button
                  type="button"
                  onClick={openResult}
                  className="kz-ghost-btn grid size-11 cursor-pointer place-items-center"
                  aria-label="Open short link"
                  title="Open link"
                >
                  <ArrowUpRight className="size-5" />
                </button>
                <button
                  type="button"
                  onClick={copyLink}
                  className="kz-cta ml-1 flex min-h-11 min-w-26 flex-1 cursor-pointer items-center justify-center gap-2 px-4 text-sm"
                  aria-live="polite"
                >
                  {copied ? (
                    <><Check className="size-4" strokeWidth={2.5} /> Copied</>
                  ) : (
                    <><Copy className="size-4" /> Copy</>
                  )}
                </button>
              </div>
            </div>
            <div className="mt-3 flex items-center justify-between gap-3 border-t border-[var(--kz-hairline)] pt-1.5">
              <button
                type="button"
                onClick={openResult}
                className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1 text-left text-[13px] text-[var(--kz-smoke)] hover:text-[var(--kz-mist)]"
                title="Open destination"
              >
                <ArrowRight className="size-4 shrink-0" />
                <span className="truncate">{result.url}</span>
              </button>
              <button
                type="button"
                onClick={reset}
                className="kz-ghost-btn flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-sm font-medium"
              >
                <Plus className="size-4 text-[var(--kz-coral)]" />
                New link
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-col gap-2.5 min-[500px]:flex-row">
              <div className="kz-inset group flex min-w-0 flex-1 items-center gap-3 pr-1 pl-4">
                <Link2
                  aria-hidden="true"
                  className="size-5 shrink-0 text-[var(--kz-smoke)] transition-colors group-focus-within:text-[var(--kz-coral)]"
                />
                <input
                  ref={inputRef}
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey) void shorten();
                  }}
                  type="text"
                  inputMode="url"
                  enterKeyHint="go"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Paste a link..."
                  aria-label="Destination URL to shorten"
                  className="h-[52px] min-w-0 flex-1 bg-transparent pr-1 text-base text-[var(--kz-mist)] placeholder:text-[var(--kz-smoke)]"
                />
                {destination && (
                  <button
                    type="button"
                    onClick={reset}
                    className="kz-ghost-btn grid size-11 shrink-0 cursor-pointer place-items-center"
                    aria-label="Clear input"
                  >
                    <X className="size-[18px]" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => void shorten()}
                disabled={working}
                className="kz-cta group flex min-h-12 shrink-0 cursor-pointer items-center justify-center gap-2.5 px-5 text-[15px] disabled:cursor-not-allowed disabled:opacity-80 sm:px-6"
              >
                {working ? (
                  <><Loader2 className="size-[18px] animate-spin" /> Shortening…</>
                ) : (
                  <>Shorten link <ArrowRight className="size-[18px] transition-transform group-hover:translate-x-0.5" /></>
                )}
              </button>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3">
              <div className="flex flex-wrap items-center gap-x-1 sm:gap-x-2">
                <button
                  type="button"
                  onClick={() => setAdvancedOpen((v) => !v)}
                  aria-expanded={advancedOpen}
                  aria-controls={advancedOpen ? "kz-link-options" : undefined}
                  className="kz-ghost-btn flex min-h-11 cursor-pointer items-center gap-1.5 px-1.5 text-[13px] font-medium aria-expanded:bg-white/5 sm:gap-2 sm:px-2.5 sm:text-sm"
                >
                  {passwordOn ? (
                    <Lock className="size-4 text-[var(--kz-coral)]" aria-label="Password protection selected" />
                  ) : (
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                  )}
                  Advanced options
                  <ChevronDown
                    className={`size-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""} ${rules.length ? "max-[360px]:hidden" : ""}`}
                    aria-hidden="true"
                  />
                </button>
                <span className="h-4 w-px bg-[var(--kz-hairline-strong)] max-[360px]:hidden" aria-hidden="true" />
                <button
                  type="button"
                  onClick={() => setRulesOpen(true)}
                  aria-haspopup="dialog"
                  className="kz-ghost-btn flex min-h-11 cursor-pointer items-center gap-1.5 px-1.5 text-[13px] font-medium sm:gap-2 sm:px-2.5 sm:text-sm"
                  title="Route, block or warn visitors by device, country, VPN…"
                >
                  <Waypoints className="size-4" aria-hidden="true" />
                  Rules
                  {rules.length > 0 && (
                    <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-[var(--kz-ember)] px-1 text-xs leading-5 text-[var(--kz-coral)]">
                      {rules.length}
                    </span>
                  )}
                </button>
              </div>
              <span className="hidden items-center gap-2 pr-1 text-xs text-[var(--kz-smoke)] sm:inline-flex">
                <Kbd className="h-6 text-xs">Enter ↵</Kbd> to shorten
              </span>
            </div>

            {advancedOpen && (
              <div id="kz-link-options" className="mt-1.5 grid min-w-0 animate-in grid-cols-1 gap-4 border-t border-[var(--kz-hairline)] pt-4 pb-3 fade-in duration-200 sm:grid-cols-2">
                <div className="min-w-0">
                  <label htmlFor="kz-slug" className="mb-2 block text-sm font-medium">
                    Custom slug
                  </label>
                  <div className="kz-inset flex min-h-12 items-center gap-0.5 px-3.5">
                    <span
                      className="max-w-[50%] shrink-0 truncate text-[15px] text-[var(--kz-smoke)]"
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
                      autoCapitalize="none"
                      autoComplete="off"
                      className="h-12 min-w-0 flex-1 bg-transparent text-base text-[var(--kz-mist)] placeholder:text-[var(--kz-smoke)]"
                      aria-invalid={Boolean(slugStatus)}
                      aria-describedby={slugTrimmed ? "kz-slug-status" : undefined}
                    />
                  </div>
                  {slugTrimmed && (
                    <p
                      id="kz-slug-status"
                      role="status"
                      className={`mt-2 text-[13px] leading-5 ${slugStatus ? "text-[var(--kz-coral)]" : "text-[var(--kz-smoke)]"}`}
                    >
                      {slugStatus || "Format accepted. Availability checked on creation."}
                    </p>
                  )}
                </div>
                <div className="min-w-0">
                  <span className="mb-2 block text-sm font-medium">Password protection</span>
                  {passwordOn ? (
                    <div className="kz-inset flex min-h-12 items-center pr-0.5 pl-3.5">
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
                        className="h-12 min-w-0 flex-1 bg-transparent text-base text-[var(--kz-mist)] placeholder:text-[var(--kz-smoke)]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        className="kz-ghost-btn min-h-11 shrink-0 cursor-pointer px-2 text-[13px] font-medium"
                        aria-pressed={showPassword}
                      >
                        {showPassword ? "Hide" : "Show"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowPassword(false);
                          setPasswordError("");
                          setRememberProtected(false);
                          setPasswordOn(false);
                          setPassword("");
                        }}
                        className="kz-ghost-btn grid size-11 shrink-0 cursor-pointer place-items-center"
                        aria-label="Remove password"
                      >
                        <X className="size-[18px]" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setShowPassword(false);
                        setPasswordError(hasRulePassword ? "Remove the password rule before protecting the whole link." : "");
                        setPasswordOn(true);
                      }}
                      className="kz-inset flex min-h-12 w-full cursor-pointer items-center gap-2.5 px-3.5 text-left text-sm text-[var(--kz-ash)] transition-colors hover:text-[var(--kz-mist)]"
                    >
                      <KeyRound className="size-4 shrink-0 text-[var(--kz-coral)]" />
                      Protect with a password
                    </button>
                  )}
                  {passwordError && <p role="alert" id="kz-password-error" className="mt-2 text-[13px] leading-5 text-[var(--kz-coral)]">{passwordError}</p>}
                </div>
                {(passwordOn || rules.length > 0) && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-[var(--kz-ash)] sm:col-span-2">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-[var(--kz-coral)]"
                      checked={rememberProtected}
                      onChange={(event) => setRememberProtected(event.target.checked)}
                    />
                    Remember this protected destination in this browser’s link history
                  </label>
                )}
              </div>
            )}
          </>
        )}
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
