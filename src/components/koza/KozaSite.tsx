// SPDX-License-Identifier: MPL-2.0
"use client";

import { Headline } from "../Headline";
import { KozaToaster } from "../KozaToaster";
import { ArrivalVeil, ShortenerSkeleton, TransferSkeleton } from "../skeletons";
import { useProductTransition } from "../transition";
import { GhostMain } from "../PageGhost";
import { isSubPage } from "@/lib/pages";
import { Shortener } from "./Shortener";
import { RecentLinks } from "./RecentLinks";
import { KozaFooter, KozaNav } from "./Sections";

export function KozaSite() {
  const target = useProductTransition();
  const leavingForBox = target === "box";

  return (
    <div className="kz-root flex min-h-dvh flex-col">
      <KozaToaster />
      <KozaNav />
      {isSubPage(target) ? (
        <GhostMain page={target} />
      ) : (
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-8">
        <Headline product={leavingForBox ? "box" : "url"} />

        <div className="mt-8 w-full max-w-xl">
          {leavingForBox ? (
            <TransferSkeleton />
          ) : (
            <ArrivalVeil skeleton={<ShortenerSkeleton />}>
              <Shortener />
            </ArrivalVeil>
          )}
        </div>

        {!leavingForBox && (
          <div className="mt-4 w-full max-w-xl">
            <RecentLinks />
          </div>
        )}
      </main>
      )}
      <KozaFooter />
    </div>
  );
}
