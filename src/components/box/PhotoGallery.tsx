// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { ChevronLeft, ChevronRight, Download, Play, X } from "lucide-react";
import { prettySize } from "./lib";
import { VideoPlayer } from "./VideoPlayer";

/* Image formats every modern browser can render. HEIC/RAW are left out on
   purpose: they'd show a broken tile, so they're saved like any other file. */
const PREVIEW_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico"]);

export function isPreviewableImage(name: string, type = ""): boolean {
  if (/^image\/(heic|heif)/i.test(type)) return false;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return PREVIEW_EXT.has(ext) || /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(type);
}

/* Containers browsers play natively. Codec support still varies (e.g. HEVC
   in .mov) — the player falls back to "download to watch" if it can't. */
const VIDEO_EXT = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);

export function isPreviewableVideo(name: string, type = ""): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXT.has(ext) || /^video\/(mp4|webm|ogg|quicktime)$/i.test(type);
}

/** shown in the page (photo or video) instead of dropped into Downloads */
export const isPreviewable = (name: string, type = "") =>
  isPreviewableImage(name, type) || isPreviewableVideo(name, type);

export interface GalleryItem {
  index: number;
  name: string;
  size: number;
  blob: Blob;
}

/** A keyed tile/viewer owns the URL for exactly one Blob. Appending another
 * item never changes the URL of an already playing video. */
function Preview({ item, thumbnail = false, single = false }: {
  item: GalleryItem;
  thumbnail?: boolean;
  single?: boolean;
}) {
  const [resource, setResource] = useState<{ blob: Blob; src: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const src = URL.createObjectURL(item.blob);
    const t = window.setTimeout(() => setResource({ blob: item.blob, src }), 0);
    return () => {
      window.clearTimeout(t);
      URL.revokeObjectURL(src);
    };
  }, [item.blob]);

  if (!resource || resource.blob !== item.blob) return <span role="status">Preparing preview…</span>;
  const { src } = resource;
  const tile = `h-full w-full ${single ? "max-h-[420px] object-contain" : "object-cover"}`;
  if (failed === src) {
    return <span className="block p-3 text-sm text-white/90">Preview unavailable. Download the original file.</span>;
  }
  if (isPreviewableVideo(item.name, item.blob.type)) {
    if (!thumbnail) return <VideoPlayer key={src} src={src} autoPlay />;
    return (
      <>
        <video src={`${src}#t=0.1`} muted playsInline preload="metadata" className={tile} onError={() => setFailed(src)} />
        <span className="absolute left-1/2 top-1/2 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-white">
          <Play className="ml-0.5 h-5 w-5" fill="currentColor" />
        </span>
      </>
    );
  }
  return (
    // A verified, ephemeral local Blob URL is not available to the Next image optimizer.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={item.name}
      className={thumbnail ? tile : "max-h-full max-w-full rounded-lg object-contain shadow-2xl"}
      onError={() => setFailed(src)}
      draggable={false}
    />
  );
}

/* Photos and videos open as a preview instead of being dropped into Downloads; every
   tile and the full-screen viewer have their own download button. */
export function PhotoGallery({
  items,
  onDownload,
}: {
  items: GalleryItem[];
  onDownload: (item: GalleryItem) => void;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const position = items.findIndex((it) => it.index === open);
  const current = items[position];
  const move = (offset: number) => {
    if (items.length > 1) setOpen(items[(position + offset + items.length) % items.length].index);
  };

  if (items.length === 0) return null;
  const single = items.length === 1;

  return (
    <>
      <div className={`grid gap-2 ${single ? "grid-cols-1" : "grid-cols-2 sm:grid-cols-3"}`}>
        {items.map((it) => (
          <div
            key={`${it.index}-${it.name}`}
            className={`group relative overflow-hidden rounded-xl border border-[var(--kz-hairline)] bg-black/40 ${
              single ? "max-h-[420px]" : "aspect-square"
            }`}
          >
            <button
              type="button"
              onClick={() => setOpen(it.index)}
              className="block h-full w-full cursor-zoom-in"
              aria-label={`Open ${it.name}`}
            >
              <Preview item={it} thumbnail single={single} />
            </button>
            <button
              type="button"
              onClick={() => onDownload(it)}
              className="absolute bottom-2 right-2 flex size-11 cursor-pointer items-center justify-center rounded-xl bg-black/65 text-white/90 backdrop-blur transition hover:bg-black/85 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100"
              aria-label={`Download ${it.name}`}
              title="Download"
            >
              <Download className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>

      {current && (
        <Dialog label={current.name} onClose={() => setOpen(null)} className="flex-col">
          <div
            className="flex h-full flex-col bg-black/90 backdrop-blur-sm"
            onKeyDown={(e) => {
              if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || items.length < 2) return;
              if ((e.target as HTMLElement).closest("[data-video-player], input, textarea, select, [role=slider]")) return;
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                move(e.key === "ArrowRight" ? 1 : -1);
              }
            }}
          >
            <div
              className="flex items-center justify-between gap-3 px-4 py-3"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="min-w-0">
                <p className="truncate text-[15px] font-medium text-white/95">{current.name}</p>
                <p className="mt-0.5 text-[13px] text-white/75">
                  {prettySize(current.size)}
                  {items.length > 1 && ` · ${position + 1} / ${items.length}`}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onDownload(current)}
                  className="kz-cta flex h-11 min-w-11 cursor-pointer items-center justify-center gap-2 px-3 text-sm"
                >
                  <Download className="size-[18px]" aria-hidden /> <span className="max-sm:sr-only">Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(null)}
                  className="flex size-11 cursor-pointer items-center justify-center rounded-lg text-white/80 hover:bg-white/10"
                  aria-label="Close preview"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            <div className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-6">
              <Preview key={current.index} item={current} />

              {items.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      move(-1);
                    }}
                    className="absolute left-3 top-1/2 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                    aria-label="Previous"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      move(1);
                    }}
                    className="absolute right-3 top-1/2 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                    aria-label="Next"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                </>
              )}
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
