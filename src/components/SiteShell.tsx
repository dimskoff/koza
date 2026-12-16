// SPDX-License-Identifier: MPL-2.0
"use client";

import { SUBPAGE_PATH } from "@/lib/pages";
import { getSite } from "@/lib/site";
import { Box, Link2 } from "lucide-react";
import { BoxMark, LinkMark } from "./marks";
import { GithubLink } from "./GithubLink";
import { getProductUrl, onNavClick, prefetchProduct, useProductTransition, type ProductMode } from "./transition";

/** Tint only the part of the actual public hostname that identifies Box.
 * An unrelated custom Box domain must not inherit a made-up prefix. */
function Wordmark({ host, base }: { host: string; base: string }) {
  const subdomain = host.endsWith(`.${base}`) ? host.slice(0, -base.length) : "";
  const name = host.slice(subdomain.length);
  const dot = name.lastIndexOf(".");
  return (
    <span className="min-w-0 truncate text-[17px] font-semibold tracking-[-0.035em] sm:text-xl">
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
  const host = product === "box" ? site.boxHost : site.host;
  const shown = current === "box" ? site.boxHost : site.host;

  return (
    <header className="px-4 sm:px-8">
      <div className="mx-auto flex min-h-16 w-full max-w-5xl items-center justify-between gap-3 sm:min-h-20">
        <a
          href={getProductUrl(product)}
          onClick={onNavClick(product)}
          className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg"
          aria-label={`${host} home`}
          title={host}
        >
          <span className="shrink-0">
            {current === "box" ? <BoxMark size={28} /> : <LinkMark size={25} />}
          </span>
          <Wordmark host={shown} base={site.host} />
        </a>
        <nav className="kz-switcher" aria-label="Products">
          {(["url", "box"] as const).map((mode) => {
            const Icon = mode === "box" ? Box : Link2;
            return (
              <a
                key={mode}
                href={getProductUrl(mode)}
                onClick={onNavClick(mode)}
                onMouseEnter={() => prefetchProduct(mode)}
                onFocus={() => prefetchProduct(mode)}
                aria-current={current === mode ? "true" : undefined}
                title={mode === "box" ? site.boxHost : site.host}
              >
                <Icon className="hidden size-4 min-[400px]:block" aria-hidden="true" />
                {mode === "box" ? "Box" : "Links"}
              </a>
            );
          })}
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-auto px-4 sm:px-8">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-center gap-x-4 border-t border-[var(--kz-hairline)] py-3 text-[13px] text-[var(--kz-smoke)] sm:justify-between sm:py-4">
        <p className="hidden sm:block">© 2026 Koza</p>
        <nav aria-label="About Koza" className="flex flex-wrap items-center justify-center gap-1">
          <a href={SUBPAGE_PATH.policy} onClick={onNavClick("policy")} className="kz-ghost-btn flex min-h-10 items-center px-2.5">Privacy</a>
          <a aria-label="status" href={SUBPAGE_PATH.status} onClick={onNavClick("status")} className="kz-ghost-btn flex min-h-10 items-center px-2.5 capitalize">status</a>
          <a href={SUBPAGE_PATH.docs} onClick={onNavClick("docs")} className="kz-ghost-btn flex min-h-10 items-center px-2.5">API</a>
          <GithubLink label="GitHub" />
        </nav>
      </div>
    </footer>
  );
}
