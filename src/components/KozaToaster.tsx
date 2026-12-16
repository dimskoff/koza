// SPDX-License-Identifier: MPL-2.0
"use client";

import { Toaster } from "sonner";

/* one toaster style for every page */
export function KozaToaster() {
  return (
    <Toaster
      position="bottom-right"
      theme="dark"
      gap={8}
      toastOptions={{
        style: {
          background: "var(--kz-graphite)",
          border: "1px solid var(--kz-hairline)",
          color: "var(--kz-mist)",
          borderRadius: "12px",
          fontFamily: "var(--font-geist-sans)",
          fontSize: "14px",
          overflowWrap: "anywhere",
          boxShadow: "0 8px 32px rgba(0,0,0,0.5)",
        },
      }}
    />
  );
}
