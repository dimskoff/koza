// SPDX-License-Identifier: MPL-2.0
"use client";

import { SUBPAGE_PATH } from "@/lib/pages";
import { getSite } from "@/lib/site";
import { ArrowUpRight, LoaderCircle } from "lucide-react";
import { BoxMark, LinkMark } from "./marks";
import { GithubLink } from "./GithubLink";
import { getProductUrl, onNavClick, prefetchProduct, useProductTransition, type ProductMode } from "./transition";

/** Tint only the part of the actual public hostname that identifies Box. */
function Wordmark({ host, base }: { host: string; base: string }) {
  const subdomain = host.endsWith(`.${base}`) ? host.slice(0, -base.length) : "";
  const name = host.slice(subdomain.length);
  const dot = name.lastIndexOf(".");
  return (
    <span className="kz-mono min-w-0 truncate text-sm font-medium tracking-tight">
      <span className="text-[var(--kz-coral)]">{subdomain}</span>
      {dot < 0 ? name : (
        <>
          {name.slice(0, dot)}<span className="text-[var(--kz-coral)]">.</span>{name.slice(dot + 1)}
        </>
      )}
    </span>
  );
}

export function SiteNav({ product }: { product: ProductMode }) {
  const site = getSite();
  const target = useProductTransition();
  const current = target === "box" || target === "url" ? target : product;
  const other = product === "box" ? "url" : "box";
  const host = product === "box" ? site.boxHost : site.host;
  const shown = current === "box" ? site.boxHost : site.host;
  const switching = current !== product;

  return (
    <header className="px-4 pt-4 sm:pt-[18px]">
      <nav className="kz-container kz-nav mx-auto flex min-h-[50px] items-center justify-between gap-2 pl-3 pr-1.5 sm:pl-4"
        aria-label="Products">
        <a
          href={getProductUrl(product)}
          onClick={onNavClick(product)}
          className="flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg"
          aria-label={`${host} home`}
          aria-current="true"
          title={host}
        >
          <span className="shrink-0">
            {current === "box" ? <BoxMark size={20} /> : <LinkMark size={20} />}
          </span>
          <Wordmark host={shown} base={site.host} />
        </a>
        <a
          href={getProductUrl(other)}
          onClick={onNavClick(other)}
          onMouseEnter={() => prefetchProduct(other)}
          onFocus={() => prefetchProduct(other)}
          className="group flex min-h-11 min-w-[76px] shrink-0 items-center justify-center rounded-[10px]"
          aria-label={other === "box" ? "Box" : "Links"}
          title={other === "box" ? site.boxHost : site.host}
        >
          <span className="kz-neutral-btn flex min-h-8 w-full items-center justify-center gap-1.5 px-2 text-xs group-hover:brightness-95">
            {other === "box" ? "box" : "url"}
            {switching ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
              : <ArrowUpRight className="size-3" aria-hidden="true" />}
          </span>
        </a>
      </nav>
    </header>
  );
}

export function SiteFooter() {
  const footerLink = "kz-ghost-btn flex min-h-11 items-center px-2";
  return (
    <footer className="mt-auto border-t border-[var(--kz-hairline)] px-4">
      <nav aria-label="About Koza" className="kz-container mx-auto flex flex-wrap items-center justify-between gap-x-1 text-xs text-[var(--kz-smoke)]">
        <a href={SUBPAGE_PATH.policy} onClick={onNavClick("policy")} className={footerLink}>Privacy</a>
        <div className="flex flex-wrap items-center">
          <GithubLink label="GitHub" />
          <a aria-label="status" href={SUBPAGE_PATH.status} onClick={onNavClick("status")} className={`${footerLink} capitalize`}>status</a>
          <a href={SUBPAGE_PATH.docs} onClick={onNavClick("docs")} className={footerLink}>API</a>
          <span className="ml-1 hidden pl-1 sm:inline">© 2026 Koza</span>
        </div>
      </nav>
    </footer>
  );
}
