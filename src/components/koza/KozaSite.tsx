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
        <main className={`kz-main ${leavingForBox ? "kz-main--box" : "kz-main--links"}`}>
          <Headline product={leavingForBox ? "box" : "url"} />
          <div className="kz-container mt-8">
            {leavingForBox ? (
              <TransferSkeleton />
            ) : (
              <ArrivalVeil skeleton={<ShortenerSkeleton />}>
                <Shortener />
              </ArrivalVeil>
            )}
          </div>
          {!leavingForBox && <RecentLinks />}
        </main>
      )}
      <KozaFooter />
    </div>
  );
}
