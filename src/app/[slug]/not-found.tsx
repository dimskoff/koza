// SPDX-License-Identifier: MPL-2.0
"use client";

import { useParams } from "next/navigation";
import { LinkGate } from "@/components/koza/LinkGate";

export default function MissingLink() {
  const { slug } = useParams<{ slug: string }>();
  return <LinkGate slug={slug || ""} initial={{ type: "missing" }} />;
}
