// SPDX-License-Identifier: MPL-2.0
"use client";

import { useState } from "react";
import contract from "../../../server/contract.json";
import { roomUrlOf } from "@/lib/site";
import { Headline } from "../Headline";
import { KozaToaster } from "../KozaToaster";
import { ArrivalVeil, ShortenerSkeleton, TransferSkeleton } from "../skeletons";
import { useProductTransition } from "../transition";
import { GhostMain } from "../PageGhost";
import { isSubPage } from "@/lib/pages";
import { TransferCard } from "./TransferCard";
import { BoxFooter, BoxNav } from "./Sections";

function RoomCodeForm() {
  const [code, setCode] = useState("");
  const normalized = code.trim().toUpperCase();
  const { roomCodeLength, roomCodeAlphabet } = contract;
  const valid = normalized.length === roomCodeLength && [...normalized].every((c) => roomCodeAlphabet.includes(c));
  return (
    <details className="mt-4 text-sm text-[var(--kz-ash)]">
      <summary className="mx-auto w-fit cursor-pointer rounded p-1">Receive with a room code</summary>
      <form
        className="kz-inset mx-auto mt-2 flex max-w-sm items-center gap-2 p-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) window.location.assign(roomUrlOf(normalized));
        }}
      >
        <label htmlFor="kz-room-code" className="sr-only">{roomCodeLength}-character room code</label>
        <input
          id="kz-room-code"
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          placeholder="Room code"
          spellCheck={false}
          autoComplete="off"
          maxLength={roomCodeLength}
          aria-invalid={normalized.length === roomCodeLength && !valid}
          className="kz-mono min-w-0 flex-1 rounded px-2 py-2 text-base uppercase tracking-widest text-[var(--kz-mist)]"
        />
        <button type="submit" className="kz-cta shrink-0 px-4 py-2 disabled:opacity-60" disabled={!valid}>Join room</button>
      </form>
      {normalized.length === roomCodeLength && !valid && (
        <p role="alert" className="mt-2 text-center text-xs">Check the {roomCodeLength} characters against the sender’s code.</p>
      )}
    </details>
  );
}

export function BoxSite() {
  const target = useProductTransition();
  const leavingForUrl = target === "url";

  return (
    <div className="kz-root flex min-h-dvh flex-col">
      <KozaToaster />
      <BoxNav />
      {isSubPage(target) ? (
        <GhostMain page={target} />
      ) : (
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-8">
        <Headline product={leavingForUrl ? "url" : "box"} />

        <div className="mt-8 w-full max-w-xl">
          {leavingForUrl ? (
            <ShortenerSkeleton />
          ) : (
            <ArrivalVeil skeleton={<TransferSkeleton />}>
              <TransferCard />
              <RoomCodeForm />
            </ArrivalVeil>
          )}
        </div>
      </main>
      )}
      <BoxFooter />
    </div>
  );
}
