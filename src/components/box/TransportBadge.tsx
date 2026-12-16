// SPDX-License-Identifier: MPL-2.0
"use client";

import { Radio, Server } from "lucide-react";
import { prettySize } from "./lib";
import { modeForBytes, type TrafficStats, type TransportMode } from "./transport-policy";

const labels = {
  "p2p-udp": "Direct", "turbo-wss": "WS relay", turn: "TURN relay",
  unverified: "WebRTC (unverified)", mixed: "Mixed",
};

function routeBreakdown(bytes: TrafficStats, exact = false): string {
  const size = (n: number) => exact ? n + " B" : prettySize(n);
  return [
    bytes.direct && "direct " + size(bytes.direct),
    bytes.turn && "TURN " + size(bytes.turn),
    bytes.ws && "WS " + size(bytes.ws),
    bytes.unknown && "unverified " + size(bytes.unknown),
  ].filter(Boolean).join(" · ");
}

export function TransportBadge({ mode, traffic }: {
  mode: TransportMode | null;
  traffic?: TrafficStats | null;
}) {
  const route = traffic ? modeForBytes(traffic) : mode;
  if (!route || route === "connecting") return null;
  const direct = route === "p2p-udp";
  return (
    <span
      className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 text-[13px] leading-5 text-[var(--kz-ash)]"
      data-testid="transport-badge"
      data-transport={route}
      data-direct={traffic?.direct}
      data-ws={traffic?.ws}
      data-turn={traffic?.turn}
      data-unknown={traffic?.unknown}
      title={traffic ? "Payload, including retries: " + routeBreakdown(traffic, true) : labels[route]}
    >
      <span className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.065] px-2.5 py-1 text-[13px] font-medium text-[var(--kz-mist)]">
        {direct ? (
          <Radio aria-hidden className="size-4 shrink-0 text-emerald-400" />
        ) : (
          <Server aria-hidden className="size-3.5 shrink-0 text-amber-300" />
        )}
        {labels[route]}
      </span>
      {traffic && route === "mixed" && (
        <span className="tabular-nums">
          <span className="sr-only">Payload by route, including retries: </span>
          {routeBreakdown(traffic)}
        </span>
      )}
    </span>
  );
}
