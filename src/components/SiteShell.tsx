// SPDX-License-Identifier: MPL-2.0
"use client";

import { SUBPAGE_PATH } from "@/lib/pages";
import { getSite } from "@/lib/site";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { BoxMark, LinkMark } from "./marks";
import { GithubLink } from "./GithubLink";
import { getProductUrl, onNavClick, prefetchProduct, switchTo, useProductTransition, type ProductMode } from "./transition";

export function SiteNav({ product }: { product: ProductMode }) {
  const site = getSite();
  const other = product === "box" ? "url" : "box";
  const switching = useProductTransition() === other;
  const host = product === "box" ? site.boxHost : site.host;
  const otherHost = other === "box" ? site.boxHost : site.host;
  const shown = switching ? otherHost : host;

  return (
    <header className="px-4 pt-4">
      <div className="kz-glass mx-auto flex min-h-12 w-full max-w-xl items-center justify-between gap-3 rounded-[14px] py-2 pl-4 pr-2">
        <a
          href={getProductUrl(product)}
          onClick={onNavClick(product)}
          className="flex min-w-0 items-center gap-2.5 rounded"
          aria-label={`${host} home`}
        >
          <span className="shrink-0">
            {(switching ? other : product) === "box" ? <BoxMark size={20} /> : <LinkMark size={20} />}
          </span>
          <span className="kz-mono min-w-0 break-all text-sm text-[var(--kz-mist)]">
            {shown}
          </span>
        </a>
        <button
          type="button"
          onClick={() => switchTo(other)}
          onMouseEnter={() => prefetchProduct(other)}
          onFocus={() => prefetchProduct(other)}
          disabled={switching}
          className="kz-neutral-btn flex h-8 w-[76px] shrink-0 cursor-pointer items-center justify-center gap-1.5 text-xs disabled:opacity-85"
          aria-label={other === "box" ? `Switch to ${otherHost}` : "Switch to URL shortener"}
          title={otherHost}
        >
          {switching && <Loader2 className="h-3 w-3 animate-spin" />}
          <span>{other}</span>
          {!switching && <ArrowUpRight className="h-3 w-3" strokeWidth={2.4} />}
        </button>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="kz-hairline-t">
      <div className="kz-mono mx-auto flex w-full max-w-xl flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-[11px] text-[var(--kz-smoke)]">
        <a href={SUBPAGE_PATH.policy} onClick={onNavClick("policy")} className="kz-ghost-btn flex items-center gap-0.5 rounded-md px-1.5 py-1">
          policy <ArrowUpRight className="h-3 w-3" />
        </a>
        <div className="flex flex-wrap items-center gap-1">
          <GithubLink />
          <a href={SUBPAGE_PATH.status} onClick={onNavClick("status")} className="kz-ghost-btn flex items-center gap-0.5 rounded-md px-1.5 py-1">
            status <ArrowUpRight className="h-3 w-3" />
          </a>
          <a href={SUBPAGE_PATH.docs} onClick={onNavClick("docs")} className="kz-ghost-btn flex items-center gap-0.5 rounded-md px-1.5 py-1">
            api <ArrowUpRight className="h-3 w-3" />
          </a>
          <p className="px-1.5">© 2026 koza</p>
        </div>
      </div>
    </footer>
  );
}
