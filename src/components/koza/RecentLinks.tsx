// SPDX-License-Identifier: MPL-2.0
"use client";

import { getSite } from "@/lib/site";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import { Copy, ExternalLink, Lock, QrCode, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { QrDialog } from "./QrCode";
import { copyText } from "@/lib/clipboard";
import {
  type KozaLink,
  getLinksSnapshot,
  getServerLinks,
  hostOf,
  isWebUrl,
  removeLink,
  shortUrlOf,
  subscribeLinks,
  migrateHistory,
  historyWarning,
  timeAgo,
} from "./lib";

interface LinkStatus {
  slug: string;
  created_at: string;
  clicks: number;
  password: boolean;
  rules: boolean;
}

interface HistoryCheck {
  key: string;
  records: Map<string, LinkStatus> | null;
}

function readStatus(value: unknown): Map<string, LinkStatus> {
  if (!Array.isArray(value)) throw new Error("Missing history status");
  const map = new Map<string, LinkStatus>();
  for (const row of value) {
    if (!row || typeof row.slug !== "string" || !Number.isFinite(Date.parse(row.created_at)) ||
      !Number.isSafeInteger(row.clicks) || row.clicks < 0 ||
      typeof row.password !== "boolean" || typeof row.rules !== "boolean") {
      throw new Error("Invalid history status");
    }
    map.set(row.slug, row);
  }
  return map;
}

function FaviconAvatar({ url }: { url: string }) {
  const host = hostOf(url);
  const letter = (host.charAt(0) || "?").toUpperCase();
  const faviconUrl =
    getSite().externalAssets && host && isWebUrl(url)
      ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`
      : undefined;

  return (
    <Avatar className="h-8 w-8 shrink-0 rounded-lg border border-[var(--kz-hairline)] bg-white/[0.04] p-1.5">
      {faviconUrl && (
        <AvatarImage
          src={faviconUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="rounded-xs object-contain"
        />
      )}
      <AvatarFallback className="kz-mono rounded-none bg-transparent text-xs uppercase text-[var(--kz-coral)]">
        {letter}
      </AvatarFallback>
    </Avatar>
  );
}

export function RecentLinks() {
  const links = useSyncExternalStore(subscribeLinks, getLinksSnapshot, getServerLinks);
  const [qrLink, setQrLink] = useState<KozaLink | null>(null);
  const warning = useSyncExternalStore(subscribeLinks, historyWarning, () => "");
  const [check, setCheck] = useState<HistoryCheck | null>(null);
  useEffect(migrateHistory, []);

  /* The list only exists in localStorage, so it shows up right after
     hydration. The first batch cascades in; links added later slide in alone. */
  const [cascade, setCascade] = useState(true);
  const hasLinks = links.length > 0;
  useEffect(() => {
    if (!hasLinks) return;
    const t = window.setTimeout(() => setCascade(false), 700);
    return () => window.clearTimeout(t);
  }, [hasLinks]);

  // Refresh only this browser's saved slugs, never request destinations.
  // Include generation in the dependency key so reusing a slug triggers a new check.
  const key = links.map((l) => l.id).join(",");
  useEffect(() => {
    if (!key) return;
    let active: AbortController | undefined;
    const refresh = async () => {
      if (document.hidden || active) return;
      const controller = new AbortController();
      active = controller;
      try {
        const response = await fetch("/api/v1/links/status", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ slugs: getLinksSnapshot().map((l) => l.slug) }),
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
        });
        if (!response.ok) throw new Error(String(response.status));
        const records = readStatus((await response.json()).links);
        if (!controller.signal.aborted) setCheck({ key, records });
      } catch {
        if (!controller.signal.aborted) setCheck({ key, records: null });
      } finally {
        active = undefined;
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      active?.abort();
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [key]);

  const records = check?.key === key ? check.records : undefined;
  const copy = async (text: string) => {
    if (await copyText(text)) toast.success("Link copied");
  };

  const open = (link: KozaLink) => {
    window.open(shortUrlOf(link.slug), "_blank", "noopener,noreferrer");
  };

  if (links.length === 0) return warning
    ? <p role="status" className="text-center text-xs text-[var(--kz-ash)]">{warning}</p>
    : null;

  return (
    <MotionConfig reducedMotion="user">
    <motion.section
      aria-label="Your links, local to this browser"
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
    >
      {warning && <p role="status" className="mb-2 text-xs text-[var(--kz-ash)]">{warning}</p>}
      {records === null && <p role="status" className="mb-2 text-xs text-[var(--kz-ash)]">Showing local history. Current link status unavailable.</p>}
      <div className="kz-edge kz-scroll max-h-[clamp(7rem,32dvh,13rem)] overflow-x-hidden overflow-y-auto">
        <ul className="divide-y divide-[var(--kz-hairline)]" aria-label="Saved short links">
          <AnimatePresence initial={true}>
          {links.map((link, i) => {
            const status = records?.get(link.slug);
            const removed = Boolean(records && !status);
            const replaced = Boolean(status && Date.parse(status.created_at) !== link.createdAt);
            const stale = removed || replaced;
            const locked = status?.password ?? link.locked;
            const rules = status?.rules ?? link.rules;
            return (
            <motion.li
              key={link.id}
              layout="position"
              /* no y/x offsets on rows: a translated row pokes out of the
                 scroll box and flashes a scrollbar for a frame */
              initial={{ opacity: 0, filter: "blur(4px)" }}
              animate={{ opacity: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, filter: "blur(4px)", transition: { duration: 0.18 } }}
              transition={{
                duration: 0.32,
                ease: [0.22, 1, 0.36, 1],
                delay: cascade ? 0.06 + Math.min(i, 5) * 0.055 : 0,
              }}
              className="group flex flex-wrap items-center gap-2 px-3 py-3 transition-colors hover:bg-white/[0.025] sm:gap-3 sm:px-4"
            >
              <FaviconAvatar url={status && !stale && !locked && !rules ? link.url : ""} />

              <button
                type="button"
                onClick={() => copy(shortUrlOf(link.slug))}
                disabled={stale}
                className="min-w-0 flex-1 cursor-pointer text-left disabled:cursor-default"
                title="Click to copy link"
              >
                <div className="flex items-center gap-1.5">
                  <p className="kz-mono flex min-w-0 flex-wrap text-[13px] text-[var(--kz-mist)]">
                    <span className="max-w-full truncate">{getSite().host}/</span>
                    <span className="min-w-0 select-all break-all text-[var(--kz-coral)]">{link.slug}</span>
                  </p>
                  {locked && !stale && (
                    <Lock aria-label="Protected" className="h-3 w-3 shrink-0 text-[var(--kz-coral)]" />
                  )}
                </div>
                <p className="kz-mono mt-0.5 break-words text-[11px] text-[var(--kz-smoke)]">
                  {removed ? "No longer available" : replaced ? "Address reused by another link" : (
                    <>
                      {link.url ? hostOf(link.url) : locked || rules ? "Private destination" : "Destination not saved"}
                      {rules && " · rules"} · {timeAgo(link.createdAt)}
                      {status ? ` · ${status.clicks} clicks` : " · unverified"}
                    </>
                  )}
                </p>
              </button>

              <div className="flex w-full shrink-0 items-center justify-end gap-0.5 sm:w-auto">
                {!stale && <>
                <IconBtn
                  label="Copy short link"
                  onClick={() => copy(shortUrlOf(link.slug))}
                >
                  <Copy className="h-3.5 w-3.5" />
                </IconBtn>
                <IconBtn label="Show QR code" onClick={() => setQrLink(link)}>
                  <QrCode className="h-3.5 w-3.5" />
                </IconBtn>
                <IconBtn label="Open destination" onClick={() => open(link)}>
                  <ExternalLink className="h-3.5 w-3.5" />
                </IconBtn>
                </>}
                <IconBtn
                  label="Remove from this list"
                  onClick={() => {
                    if (removeLink(link.id)) toast("Removed from this browser’s history");
                    else toast.warning("Hidden in this tab only. Browser storage could not be updated.");
                  }}
                  danger
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconBtn>
              </div>
            </motion.li>
          );})}
          </AnimatePresence>
        </ul>
      </div>
    </motion.section>

      {qrLink && links.some((l) => l.id === qrLink.id) &&
        (!records || Date.parse(records.get(qrLink.slug)?.created_at ?? "") === qrLink.createdAt) && (
          <QrDialog value={shortUrlOf(qrLink.slug)} onClose={() => setQrLink(null)} />
        )}
    </MotionConfig>
  );
}

function IconBtn({
  children,
  label,
  onClick,
  danger,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`cursor-pointer rounded-lg p-2 transition-colors ${
        danger
          ? "text-[var(--kz-ash)] hover:bg-red-500/10 hover:text-red-400"
          : "text-[var(--kz-ash)] hover:bg-white/[0.06] hover:text-[var(--kz-mist)]"
      }`}
    >
      {children}
    </button>
  );
}
