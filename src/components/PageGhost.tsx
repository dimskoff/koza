// SPDX-License-Identifier: MPL-2.0
"use client";

import type { ReactNode } from "react";
import { Headline } from "./Headline";
import { ShortenerSkeleton, TransferSkeleton, useArrivalRelease } from "./skeletons";
import type { PageTarget } from "@/lib/pages";
import { useProductTransition } from "./transition";

export { STATUS_MAIN_CLASS } from "@/lib/pages";

const HOME_MAIN_CLASS = "flex flex-1 flex-col items-center justify-center px-4 py-8";

/* Never mount a second docs/status/policy tree solely to display a placeholder. */
export function GhostMain({ page }: { page: PageTarget }) {
  switch (page) {
    case "url":
      return (
        <main className={HOME_MAIN_CLASS} aria-hidden="true">
          <Headline product="url" />
          <div className="mt-8 w-full max-w-xl">
            <ShortenerSkeleton />
          </div>
        </main>
      );
    case "box":
      return (
        <main className={HOME_MAIN_CLASS} aria-hidden="true">
          <Headline product="box" />
          <div className="mt-8 w-full max-w-xl">
            <TransferSkeleton />
          </div>
        </main>
      );
    case "status":
    case "docs":
    case "policy":
      return (
        <main className={HOME_MAIN_CLASS} aria-hidden="true" inert>
          <div className="mx-auto w-full max-w-xl space-y-4">
            <div className="mx-auto h-8 w-2/3 rounded-lg bg-white/[0.07]" />
            <div className="kz-edge space-y-4 p-5">
              {[1, 2, 3].map((n) => <div key={n} className="h-8 rounded-md bg-white/[0.06]" />)}
            </div>
          </div>
        </main>
      );
  }
}

/* Wraps a page's <main>. On arrival via a page transition it starts covered
   by its own ghost and crossfades into the real content. The wrapper keeps the
   flex-column layout of the page root, so <main className="flex-1 …"> behaves
   exactly as if it were a direct child. */
export function PageArrival({ page, children }: { page: PageTarget; children: ReactNode }) {
  const visible = useArrivalRelease();
  const leavingTo = useProductTransition();
  /* leaving: become the destination's skeleton until the browser navigates */
  if (leavingTo && leavingTo !== page) return <GhostMain page={leavingTo} />;
  return (
    <div className="relative flex flex-1 flex-col">
      <div className="kz-veil-content flex flex-1 flex-col">{children}</div>
      {visible && (
        <div className="kz-veil kz-veil-page pointer-events-none absolute inset-0 flex flex-col">
          <GhostMain page={page} />
        </div>
      )}
    </div>
  );
}
