// SPDX-License-Identifier: MPL-2.0
"use client";

import { getSite } from "@/lib/site";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Copy, ExternalLink, Link2, Lock, Monitor, QrCode, Trash2, Unlink2 } from "lucide-react";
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

function LinkAvatar({ url, locked, stale }: { url: string; locked: boolean; stale: boolean }) {
  const host = hostOf(url);
  const Icon = stale ? Unlink2 : locked ? Lock : Link2;
  const faviconUrl =
    getSite().externalAssets && host && isWebUrl(url)
      ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`
      : undefined;

  return (
    <Avatar aria-hidden="true" className="size-10 rounded-xl border border-[var(--kz-hairline)] bg-white/[0.04] p-2">
      {faviconUrl && (
        <AvatarImage
          src={faviconUrl}
          alt=""
          referrerPolicy="no-referrer"
          className="rounded-xs object-contain"
        />
      )}
      <AvatarFallback className="rounded-none bg-transparent text-sm font-medium text-[var(--kz-ash)]">
        {host ? host.charAt(0).toUpperCase() : <Icon className="size-[18px]" />}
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
    ? <p role="status" className="mt-4 max-w-2xl text-center text-sm text-[var(--kz-ash)]">{warning}</p>
    : null;

  return (
    <section aria-label="Your links, local to this browser" className="mt-8 w-full max-w-2xl">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <h2 className="text-base font-semibold tracking-tight">Recent links</h2>
        <span className="flex items-center gap-1.5 text-xs text-[var(--kz-smoke)]">
          <Monitor className="size-3.5" aria-hidden="true" /> This browser
        </span>
      </div>
      {warning && <p role="status" className="mb-2 px-1 text-[13px] text-[var(--kz-ash)]">{warning}</p>}
      {records === null && (
        <p role="status" className="mb-2 px-1 text-[13px] text-[var(--kz-ash)]">
          Showing local history. Current link status unavailable.
        </p>
      )}

      <ul
        aria-label="Saved short links"
        className={`divide-y divide-[var(--kz-hairline)] border-y border-[var(--kz-hairline)] ${
          links.length > 4 ? "kz-scroll max-h-[clamp(16rem,48dvh,26rem)] overflow-x-hidden overflow-y-auto" : ""
        }`}
      >
        {links.map((link) => {
          const status = records?.get(link.slug);
          const removed = Boolean(records && !status);
          const replaced = Boolean(status && Date.parse(status.created_at) !== link.createdAt);
          const stale = removed || replaced;
          const locked = status?.password ?? link.locked;
          const rules = status?.rules ?? link.rules;
          return (
            <li
              key={link.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 py-3 transition-colors hover:bg-white/[0.025]"
            >
              <LinkAvatar
                url={status && !stale && !locked && !rules ? link.url : ""}
                locked={locked}
                stale={stale}
              />
              <button
                type="button"
                onClick={() => copy(shortUrlOf(link.slug))}
                disabled={stale}
                className="group min-h-11 min-w-0 flex-1 cursor-pointer rounded-md text-left disabled:cursor-default"
                title={stale ? undefined : "Click to copy link"}
              >
                <span className="block text-[15px] leading-5 tracking-tight [overflow-wrap:anywhere]">
                  <span className="text-[var(--kz-ash)]">{getSite().host}/</span><span className="select-all font-semibold transition-colors group-enabled:group-hover:text-[var(--kz-coral)]">{link.slug}</span>
                  {locked && !stale && <span className="sr-only"> (Protected)</span>}
                </span>
                <span className="mt-1 block text-[13px] leading-[18px] text-[var(--kz-smoke)] [overflow-wrap:anywhere]">
                  {removed ? "No longer available" : replaced ? "Address reused by another link" : (
                    <>
                      {link.url ? hostOf(link.url) : locked || rules ? "Private destination" : "Destination not saved"}
                      {rules && " · rules"} · {timeAgo(link.createdAt)}
                      {status ? ` · ${status.clicks} ${status.clicks === 1 ? "click" : "clicks"}` : " · unverified"}
                    </>
                  )}
                </span>
              </button>
              <div className={stale ? "shrink-0" : "flex w-full shrink-0 items-center justify-between min-[500px]:w-auto min-[500px]:justify-end"}>
                {!stale && (
                  <>
                    <IconBtn label="Copy short link" onClick={() => copy(shortUrlOf(link.slug))}>
                      <Copy className="size-[17px]" />
                      <span className="min-[500px]:hidden">Copy</span>
                    </IconBtn>
                    <IconBtn label="Show QR code" onClick={() => setQrLink(link)}>
                      <QrCode className="size-[17px]" />
                      <span className="min-[500px]:hidden">QR</span>
                    </IconBtn>
                    <IconBtn label="Open destination" onClick={() => open(link)}>
                      <ExternalLink className="size-[17px]" />
                      <span className="min-[500px]:hidden">Open</span>
                    </IconBtn>
                  </>
                )}
                <IconBtn
                  label="Remove from this list"
                  onClick={() => {
                    if (removeLink(link.id)) toast("Removed from this browser’s history");
                    else toast.warning("Hidden in this tab only. Browser storage could not be updated.");
                  }}
                  danger
                >
                  <Trash2 className="size-[17px]" />
                </IconBtn>
              </div>
            </li>
          );
        })}
      </ul>

      {qrLink && links.some((l) => l.id === qrLink.id) &&
        (!records || Date.parse(records.get(qrLink.slug)?.created_at ?? "") === qrLink.createdAt) && (
          <QrDialog value={shortUrlOf(qrLink.slug)} onClose={() => setQrLink(null)} />
        )}
    </section>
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
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] px-2 text-[13px] font-medium transition-colors ${
        danger
          ? "text-[var(--kz-ash)] hover:bg-red-500/10 hover:text-red-400"
          : "text-[var(--kz-ash)] hover:bg-white/[0.06] hover:text-[var(--kz-mist)]"
      }`}
    >
      {children}
    </button>
  );
}
