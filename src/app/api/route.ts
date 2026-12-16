// SPDX-License-Identifier: MPL-2.0
import { NextResponse } from "next/server";
import { getSite } from "@/lib/site";

// The inbound URL may carry the proxy's internal hostname.
export function GET() {
  return NextResponse.redirect(new URL("/api/v1", getSite().baseUrl), 307);
}
