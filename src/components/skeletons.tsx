// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useState, type ReactNode } from "react";

/* Keep the same bounds as the interactive areas without duplicating inactive
   inputs, labels, or focusable controls during a product switch. */
export function ShortenerSkeleton() {
  return (
    <div className="kz-edge w-full p-3" aria-hidden="true">
      <div className="flex items-center gap-3">
        <span className="ml-2 h-4 w-1/3 rounded bg-white/[0.07]" />
        <span className="ml-auto h-11 w-28 rounded-xl bg-white/[0.09]" />
      </div>
      <div className="mt-4 flex h-7 items-center gap-4 px-2">
        <span className="h-3 w-24 rounded bg-white/[0.05]" />
        <span className="h-3 w-14 rounded bg-white/[0.05]" />
      </div>
    </div>
  );
}

export function TransferSkeleton() {
  return (
    <div className="kz-edge flex w-full flex-col items-center justify-center gap-4 py-12" aria-hidden="true">
      <span className="size-14 rounded-2xl bg-white/[0.06]" />
      <span className="h-5 w-36 rounded-md bg-white/[0.08]" />
      <span className="h-3 w-44 rounded bg-white/[0.05]" />
      <span className="h-11 w-32 rounded-xl bg-white/[0.09]" />
    </div>
  );
}

/* ── arrival crossfade ───────────────────────────────────────────────────
   When the user switches product (url ↔ box) the leaving page shows the
   destination skeleton, then navigates with #koza:switch-arrival. An inline
   script in <head> turns that hash into html[data-arrive] BEFORE first paint,
   so the arriving page starts on the very same skeleton and crossfades into
   the real card — no flash, no hydration mismatch. */

export function useArrivalRelease() {
  // Match server markup on hydration, then unmount hidden animations entirely.
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animate = root.hasAttribute("data-arrive") && !document.hidden && !reduce;
    const release = () => root.removeAttribute("data-arrive");
    const dismiss = () => {
      release();
      setVisible(false);
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) dismiss();
    };
    const fade = window.setTimeout(release, animate ? 60 : 0);
    const remove = window.setTimeout(dismiss, animate ? 420 : 0);
    window.addEventListener("pageshow", restored);
    window.addEventListener("pagehide", dismiss);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(remove);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("pagehide", dismiss);
    };
  }, []);
  return visible;
}

export function ArrivalVeil({ skeleton, children }: { skeleton: ReactNode; children: ReactNode }) {
  const visible = useArrivalRelease();
  return (
    <div className="relative w-full">
      <div className="kz-veil-content">{children}</div>
      {visible && <div className="kz-veil pointer-events-none absolute inset-x-0 top-0">{skeleton}</div>}
    </div>
  );
}
