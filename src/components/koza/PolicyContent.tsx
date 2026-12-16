// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from "react";
import { getSite } from "@/lib/site";

export const POLICY_MAIN_CLASS = "mx-auto flex w-full max-w-xl flex-1 flex-col justify-center px-4 py-10";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="p-5">
      <h2 className="break-words text-[14px] font-medium text-[var(--kz-mist)]">{title}</h2>
      <div className="mt-1.5 space-y-3 text-[13px] leading-relaxed text-[var(--kz-ash)]">{children}</div>
    </section>
  );
}

export function PolicyContent() {
  const { host, boxHost, externalAssets, localIceOnly, stunUrls } = getSite();
  return (
    <>
      <h1 className="text-2xl font-medium tracking-[-0.02em] text-[var(--kz-mist)] sm:text-3xl">
        Data{" "}
        <span className="bg-gradient-to-r from-[var(--kz-coral)] to-[#ffb0a6] bg-clip-text text-transparent">
          policy
        </span>
        .
      </h1>
      <p className="kz-mono mt-1.5 text-[12px] text-[var(--kz-smoke)]">
        What this instance stores and where your data travels
      </p>
      <div className="kz-edge mt-6 divide-y divide-[var(--kz-hairline)] overflow-hidden">
        <Section title={"1. Short links (" + host + ")"}>
          <p>
            The service keeps the destination, short name, creation time, rules, counters and an
            optional salted password hash until the link is deleted. Anyone with an unprotected
            link can learn its destination. Removing a link from browser history does not remove
            the server record.
          </p>
          <p>
            If the operator enables Google Safe Browsing, the server sends full web URLs,
            including redirect targets in rules, to Google for checking when a link is created.
            Avoid putting secrets in a URL.
          </p>
        </Section>
        <Section title="2. Visits and network lookups">
          <p>
            Decisions can use your IP address, browser, language, referrer, URL parameters and
            earlier visits. The service keeps short-lived counters to limit requests, plus
            temporary decision and retry identifiers. A notice or password prompt is not a
            completed redirect.
          </p>
          <p>
            When enabled, network rules can send your public IP to proxycheck.io and, on
            failure, ipwho.is. The server caches successful lookups by IP in memory for one
            hour and failures for one minute. Expired entries are swept every minute.
            External services and the operator’s proxies may have separate retention policies.
          </p>
        </Section>
        <Section title={"3. File offers (" + boxHost + ")"}>
          <p>
            Opening a room sends file names and sizes, not file contents. The service stores
            the offer, room code, sender credentials, timing information, relay counters and
            any password hash. A locked offer still shows file count and total size.
          </p>
          <p>
            Check the expiry shown on the offer. Closing or expiring a room ends active
            transfers and prevents new joins. Its live record is removed during cleanup;
            unavailable storage can delay deletion. Older database pages, upgrade snapshots
            and backups may retain metadata until the operator removes them.
          </p>
        </Section>
        <Section title="4. How your files travel">
          <p>
            Direct-only mode sends file data over an encrypted WebRTC connection or stops
            if a direct route is unavailable. Signaling still uses the service. Peers may learn
            each other’s network address. SHA-256 checks verify file content, not the identity
            of the sender.
          </p>
          <p>
            In automatic mode some or all bytes may pass through a relay. TURN forwards
            encrypted WebRTC traffic. A WebSocket or HTTP relay can see file contents. The
            Koza API forwards those bytes in memory rather than saving a file. Protect remote
            connections with HTTPS and only use an operator you trust.
          </p>
          <p>
            {localIceOnly ? "This site disables external STUN and TURN discovery."
              : "Configured TURN relays can see network addresses and traffic volume."}
            {!localIceOnly && stunUrls.length > 0 && (
              <> For connection discovery, these STUN services can see your network address:{" "}
                <span className="break-all">{stunUrls.join(", ")}</span>.
              </>
            )}
          </p>
        </Section>
        <Section title="5. Your browser">
          <p>
            Recent links use local storage if available. Clear them in the history panel or
            clear site data in your browser. The browser may keep previews, temporary downloads
            or saved files after a room closes.
          </p>
          <p>
            {externalAssets
              ? "If enabled for a public link, Google’s favicon service receives the destination domain. A GitHub request can fetch the repository’s star count, cached in this tab’s session."
              : "This site does not request icons from Google or star counts from GitHub."}
          </p>
        </Section>
      </div>
    </>
  );
}
