// SPDX-License-Identifier: MPL-2.0
"use client";

import { getSite, signalUrl } from "@/lib/site";
import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { BoxMark, CubeMark, LinkMark } from "../marks";

interface ServiceHealth {
  ok?: boolean;
  status?: string;
}

interface StatsData {
  status?: string;
  uptime_seconds?: number;
  links_count?: number | null;
  total_clicks?: number | null;
  rooms_count?: number;
  services?: {
    http_api?: ServiceHealth;
    ws_signaling?: ServiceHealth;
    storage?: ServiceHealth;
    turn_ice?: ServiceHealth;
  };
}

interface Check {
  stats: StatsData | null;
  latency: number | null;
  signal: boolean;
  checkedAt: Date;
}

const CHECK_TIMEOUT = 6000;
const REFRESH_INTERVAL = 30_000;

function probe(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(signalUrl());
    } catch {
      resolve(false);
      return;
    }
    const ts = Date.now();
    const finish = (ok: boolean) => {
      signal.removeEventListener("abort", cancel);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
      resolve(ok);
    };
    const cancel = () => finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    ws.onopen = () => ws.send(JSON.stringify({ type: "ping", ts }));
    ws.onerror = ws.onclose = cancel;
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        finish(message?.type === "pong" && message.ts === ts);
      } catch {
        finish(false);
      }
    };
  });
}

async function checkApi(signal: AbortSignal): Promise<Pick<Check, "stats" | "latency">> {
  const started = performance.now();
  try {
    const response = await fetch("/api/v1/stats", { cache: "no-store", signal });
    if (response.ok || response.status === 503) {
      const stats = await response.json() as StatsData;
      return { stats, latency: Math.max(1, Math.round(performance.now() - started)) };
    }
  } catch {
    // Surface failures below, never substitute stale success or zero-valued counters.
  }
  return { stats: null, latency: null };
}

function fmtUptime(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  return `${h}h ${m}m`;
}

const count = (value: number | null | undefined) => typeof value === "number" && Number.isFinite(value)
  ? value.toLocaleString()
  : "—";

function health(value: ServiceHealth | undefined) {
  return typeof value?.ok === "boolean" ? value.ok : null;
}

export function StatusDashboard() {
  const [check, setCheck] = useState<Check | null>(null);
  const [checking, setChecking] = useState(true);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let active: AbortController | null = null;
    let timer: number | undefined;
    const run = async () => {
      if (active || document.hidden) return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      active = controller;
      setChecking(true);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CHECK_TIMEOUT)]);
      const [api, ws] = await Promise.all([checkApi(signal), probe(signal)]);
      if (controller.signal.aborted) return;
      active = null;
      setCheck({ ...api, signal: ws, checkedAt: new Date() });
      setChecking(false);
      timer = window.setTimeout(run, REFRESH_INTERVAL);
    };
    const pause = () => {
      window.clearTimeout(timer);
      active?.abort();
      active = null;
    };
    const visibility = () => {
      if (document.hidden) pause();
      else void run();
    };
    refresh.current = run;
    timer = window.setTimeout(run, 0);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pause);
    window.addEventListener("pageshow", visibility);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("pageshow", visibility);
    };
  }, []);

  const site = getSite();
  const stats = check?.stats;
  const services = [
    {
      name: site.host,
      desc: "HTTP API response",
      ok: check && !stats ? false : health(stats?.services?.http_api),
      mark: <LinkMark size={16} />,
    },
    {
      name: "Link storage",
      desc: "Reported by the API",
      ok: health(stats?.services?.storage),
      mark: <CubeMark size={16} />,
    },
    {
      name: site.boxHost,
      desc: "WebSocket signaling round trip",
      ok: check?.signal === false ? false : health(stats?.services?.ws_signaling),
      mark: <BoxMark size={16} />,
    },
  ];
  const degraded = stats?.status === "degraded" || services.some((s) => s.ok === false);
  const verified = stats?.status === "operational" && services.every((s) => s.ok === true);
  const title = !check ? "Checking services" : degraded ? "Service degraded" : verified ? "Checks passed" : "Status incomplete";
  const ice = stats?.services?.turn_ice?.status;

  return (
    <div className="w-full max-w-xl">
      <h1 className="text-center text-3xl font-medium tracking-tight text-[var(--kz-mist)] sm:text-4xl" aria-live="polite">
        {title}<span className="text-[var(--kz-coral)]">.</span>
      </h1>
      <div className="kz-edge mt-7 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--kz-hairline)] px-4 py-3">
          <div className="kz-mono flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-[11px] text-[var(--kz-ash)]">
            {check && <time dateTime={check.checkedAt.toISOString()}>Checked {check.checkedAt.toLocaleTimeString()}</time>}
            {checking && <span>Checking…</span>}
            {check?.latency != null && <span>{check.latency} ms</span>}
            {stats?.uptime_seconds != null && <span>Up {fmtUptime(stats.uptime_seconds)}</span>}
          </div>
          <button
            type="button"
            onClick={() => refresh.current()}
            disabled={checking}
            className="kz-ghost-btn shrink-0 rounded-md p-2 disabled:cursor-wait"
            aria-label="Refresh status"
          >
            <RefreshCw className={`h-4 w-4 ${checking ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="space-y-3 p-3 sm:p-5">
          <ul className="kz-inset divide-y divide-[var(--kz-hairline)]" aria-label="Service checks">
            {services.map((service) => (
              <li key={service.desc} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--kz-hairline)] bg-white/[0.03]">
                    {service.mark}
                  </span>
                  <div className="kz-mono min-w-0">
                    <p className="break-all text-[13px] font-medium text-[var(--kz-mist)]">{service.name}</p>
                    <p className="text-[11px] text-[var(--kz-smoke)]">{service.desc}</p>
                  </div>
                </div>
                <span className="kz-mono flex shrink-0 items-center gap-1.5 pl-11 text-xs text-[var(--kz-ash)] sm:pl-0">
                  <span className={`h-1.5 w-1.5 rounded-full ${service.ok === null ? "bg-amber-400" : service.ok ? "bg-emerald-400" : "bg-red-400"}`} />
                  {!check ? "Checking" : service.ok === null ? "Unknown" : service.ok ? "Operational" : "Unavailable"}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs leading-relaxed text-[var(--kz-ash)]">
            {site.localIceOnly ? "Local ICE only." : ice === "configured" ? "TURN configured." : ice === "stun-only" ? "No TURN configured." : "TURN configuration unknown."}
            {" "}These checks do not test ICE, TURN connectivity or file delivery.
          </p>
        </div>

        <div className="kz-mono flex flex-wrap justify-between gap-2 border-t border-[var(--kz-hairline)] px-4 py-3 text-[11px] text-[var(--kz-ash)]">
          <span>{count(stats?.links_count)} links · {count(stats?.total_clicks)} clicks</span>
          <span>{count(stats?.rooms_count)} active room{stats?.rooms_count === 1 ? "" : "s"}</span>
        </div>
      </div>
    </div>
  );
}
