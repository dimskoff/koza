// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useState, type ReactNode } from "react";

/* Keep the same bounds as the interactive areas without duplicating inactive
   inputs, labels, or focusable controls during a product switch. */
export function ShortenerSkeleton() {
  return (
    <div className="kz-edge w-full px-3 pt-3 pb-1.5 sm:px-4 sm:pt-4 sm:pb-2" aria-hidden="true">
      <div className="flex flex-col gap-2.5 min-[500px]:flex-row">
        <span className="h-[52px] rounded-xl bg-white/[0.05] min-[500px]:flex-1" />
        <span className="min-h-12 rounded-xl bg-white/[0.09] min-[500px]:w-40" />
      </div>
      <div className="mt-1.5 flex h-11 items-center gap-5 px-2">
        <span className="h-3 w-28 rounded bg-white/[0.05]" />
        <span className="h-3 w-14 rounded bg-white/[0.05]" />
      </div>
    </div>
  );
}

export function TransferSkeleton() {
  return (
    <div className="kz-edge w-full" aria-hidden="true">
      <div className="flex flex-col items-center py-[clamp(24px,4vw,36px)]">
        <span className="aspect-[124/90] w-[clamp(88px,14vw,110px)] rounded-2xl bg-white/[0.06]" />
        <span className="mt-4 h-5 w-36 rounded-md bg-white/[0.08]" />
        <span className="mt-3 h-3 w-44 rounded bg-white/[0.05]" />
        <span className="mt-6 h-11 w-36 rounded-xl bg-white/[0.09]" />
      </div>
      <div className="flex flex-col items-center gap-4 border-t border-[var(--kz-hairline)] px-4 py-4 sm:flex-row sm:justify-between sm:px-6">
        <span className="h-4 w-32 rounded bg-white/[0.06]" />
        <span className="h-11 w-full rounded-xl bg-white/[0.05] sm:w-64" />
      </div>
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
