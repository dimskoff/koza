// SPDX-License-Identifier: MPL-2.0
"use client";

import { Radio, Server } from "lucide-react";
import { prettySize } from "./lib";
import { modeForBytes, type TrafficStats, type TransportMode } from "./transport-policy";

const labels = {
  "p2p-udp": "direct", "turbo-wss": "WS relay", turn: "TURN relay",
  unverified: "WebRTC (unverified)", mixed: "mixed",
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
      className="kz-mono inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] text-[var(--kz-smoke)]"
      data-testid="transport-badge"
      data-transport={route}
      data-direct={traffic?.direct}
      data-ws={traffic?.ws}
      data-turn={traffic?.turn}
      data-unknown={traffic?.unknown}
      title={traffic ? "Payload, including retries: " + routeBreakdown(traffic, true) : labels[route]}
    >
      {direct ? (
        <Radio aria-hidden className="h-3.5 w-3.5 text-emerald-400" />
      ) : (
        <Server aria-hidden className="h-3.5 w-3.5 text-amber-400" />
      )}
      <span>{labels[route]}</span>
      {traffic && route === "mixed" && <span>{routeBreakdown(traffic)}</span>}
    </span>
  );
}
