// SPDX-License-Identifier: MPL-2.0
import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { ARRIVAL_SCRIPT } from "@/lib/arrival";
import { getSite } from "@/lib/site";
import "./globals.css";

export const viewport: Viewport = {
  themeColor: "#050506",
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
      className="dark bg-[#050506]"
      style={{ backgroundColor: "#050506", colorScheme: "dark" }}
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
        className="bg-[#050506] text-[#e6e6e6] antialiased"
        style={{ backgroundColor: "#050506", colorScheme: "dark" }}
      >
        {children}
      </body>
    </html>
  );
}
