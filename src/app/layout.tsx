// SPDX-License-Identifier: MPL-2.0
import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { ARRIVAL_SCRIPT } from "@/lib/arrival";
import { getSite } from "@/lib/site";
// Self-hosted WOFF2 subsets. Preserve the package license at /licenses/geist-OFL.txt.
import "@fontsource-variable/geist";
import "./globals.css";

export const viewport: Viewport = {
  themeColor: "#0a0a0b",
  colorScheme: "dark",
};

export async function generateMetadata(): Promise<Metadata> {
  const { host, baseUrl } = getSite();
  return {
    metadataBase: new URL(baseUrl),
    title: host,
    description: "Short links, zero strings.",
    icons: { icon: "/logo.svg" },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  /* render per request so domains come from the runtime env, not build time */
  await connection();
  const site = getSite();
  const siteJson = JSON.stringify(site).replace(/</g, "\\u003c");

  return (
    <html
      lang="en"
      className="dark bg-[#0a0a0b]"
      style={{ backgroundColor: "#0a0a0b", colorScheme: "dark" }}
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{ __html: `window.__KOZA_SITE__=${siteJson};${ARRIVAL_SCRIPT}` }}
        />
        <link rel="preconnect" href={site.boxUrl} />
        <link rel="preconnect" href={site.baseUrl} />
      </head>
      <body
        className="bg-[#0a0a0b] text-[#f5f4f3] antialiased"
        style={{ backgroundColor: "#0a0a0b", colorScheme: "dark" }}
      >
        {children}
      </body>
    </html>
  );
}
