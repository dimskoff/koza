// SPDX-License-Identifier: MPL-2.0
import type { Metadata } from "next";
import { ApiDocs } from "@/components/koza/ApiDocs";
import { getSite } from "@/lib/site";

export function generateMetadata(): Metadata {
  return {
    title: `api · ${getSite().host}`,
    description: "Create and resolve Koza short links, inspect offers and manage file transfer rooms.",
  };
}

export default function DocsPage() {
  return <ApiDocs />;
}
