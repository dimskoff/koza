// SPDX-License-Identifier: MPL-2.0
"use client";

import { useState } from "react";
import { ArrowDownToLine, ArrowRight } from "lucide-react";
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

/** Accept a pasted room link or a code with stray spaces. A maxLength would
 * cut the paste before it can be cleaned up. */
function readCode(input: string): string {
  const code = /\/r\/([^/?#\s]+)/i.exec(input)?.[1] ?? input.replace(/\s+/g, "");
  return code.slice(0, contract.roomCodeLength).toUpperCase();
}

function RoomCodeForm() {
  const [code, setCode] = useState("");
  const normalized = code.trim().toUpperCase();
  const { roomCodeLength, roomCodeAlphabet } = contract;
  const valid = normalized.length === roomCodeLength && [...normalized].every((c) => roomCodeAlphabet.includes(c));
  const invalid = normalized.length === roomCodeLength && !valid;

  return (
    <form
      className="border-t border-[var(--kz-hairline)] px-4 py-4 sm:px-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) window.location.assign(roomUrlOf(normalized));
      }}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <label htmlFor="kz-room-code" className="flex items-center justify-center gap-2 text-sm font-medium">
          <ArrowDownToLine aria-hidden className="size-4 text-[var(--kz-ash)]" />
          Have a room code?
        </label>
        <div className="flex gap-2">
          <div className="kz-inset min-w-0 flex-1 sm:w-44">
            <input
              id="kz-room-code"
              value={code}
              onChange={(event) => setCode(readCode(event.target.value))}
              placeholder="Room code"
              aria-label={`${roomCodeLength}-character room code`}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="characters"
              aria-invalid={invalid}
              aria-describedby={invalid ? "code-error" : undefined}
              className="kz-mono h-11 w-full rounded-[inherit] bg-transparent px-3 text-center text-base uppercase tracking-widest placeholder:font-sans placeholder:text-sm placeholder:normal-case placeholder:tracking-normal placeholder:text-[var(--kz-smoke)]"
            />
          </div>
          <button type="submit"
            className="kz-neutral-btn inline-flex h-11 shrink-0 cursor-pointer items-center justify-center gap-2 px-4 text-sm disabled:cursor-not-allowed disabled:opacity-50"
            disabled={!valid}>
            Join <ArrowRight className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      {invalid && (
        <p role="alert" id="code-error" className="mt-2 text-center text-sm text-[var(--kz-coral)] sm:text-right">
          Check the {roomCodeLength} characters against the sender’s code.
        </p>
      )}
    </form>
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
        <main className={`kz-main ${leavingForUrl ? "kz-main--links" : "kz-main--box"}`}>
          {leavingForUrl ? (
            <>
              <Headline product="url" />
              <div className="kz-container mt-8"><ShortenerSkeleton /></div>
            </>
          ) : (
            <div className="kz-container">
              <ArrivalVeil skeleton={
                <div aria-hidden="true">
                  <Headline product="box" />
                  <div className="mt-8"><TransferSkeleton /></div>
                </div>
              }>
                <TransferCard receiveForm={<RoomCodeForm />} />
              </ArrivalVeil>
            </div>
          )}
        </main>
      )}
      <BoxFooter />
    </div>
  );
}
