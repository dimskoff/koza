// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import { Copy, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { copyText } from "@/lib/clipboard";

interface KozaQrProps {
  value: string;
  size?: number;
}

export function KozaQr({ value, size = 196 }: KozaQrProps) {
  const [attempt, setAttempt] = useState(0);
  return <QrImage key={`${size}:${value}:${attempt}`} value={value} size={size} retry={() => setAttempt((n) => n + 1)} />;
}

function QrImage({ value, size, retry }: Required<KozaQrProps> & { retry: () => void }) {
  const holder = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    let cancelled = false;
    import("qr-code-styling").then((mod) => {
      if (cancelled || !holder.current) return;
      const qr = new mod.default({
        width: size, height: size, type: "svg", data: value,
        // A light quiet zone and dark modules are more reliable than an inverted QR.
        margin: Math.ceil(size * 0.14),
        dotsOptions: { color: "#101114", type: "square" },
        backgroundOptions: { color: "#fff" },
      });
      holder.current.replaceChildren();
      qr.append(holder.current);
      setState("ready");
    }).catch(() => {
      if (!cancelled) setState("failed");
    });
    return () => { cancelled = true; };
  }, [value, size]);

  if (state === "failed") {
    return (
      <div role="alert" className="text-center text-sm text-[var(--kz-mist)]">
        QR unavailable. You can still copy the link.
        <button type="button" className="kz-neutral-btn mt-2 block w-full p-2" onClick={retry}>Retry QR</button>
      </div>
    );
  }
  return (
    <div className="relative max-w-full" style={{ width: size, aspectRatio: "1" }}>
      {state === "loading" && <span className="absolute inset-0 grid place-items-center text-sm" role="status">Loading QR…</span>}
      <div ref={holder} role="img" aria-label={`QR code for ${value}`} className="[&_svg]:h-auto [&_svg]:max-w-full" />
    </div>
  );
}

export function QrDialog({ value, room = false, onClose }: {
  value: string;
  room?: boolean;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog label={room ? "QR code for the room" : "QR code for the short link"} onClose={onClose}>
      <div className="kz-key m-auto max-h-[92dvh] w-full max-w-xs overflow-auto p-5">
        <div className="flex items-center justify-between">
          <h2 className="kz-mono text-xs uppercase tracking-wider text-[var(--kz-ash)]">
            Scan to {room ? "join" : "open"}
          </h2>
          <button type="button" onClick={onClose} className="kz-ghost-btn rounded-lg p-2" aria-label="Close QR">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-4 flex justify-center">
          <KozaQr value={value} />
        </div>
        <p className="kz-mono mt-4 select-all break-all text-center text-xs text-[var(--kz-mist)]">{value}</p>
        <button
          type="button"
          onClick={async () => setCopied(await copyText(value))}
          className="kz-neutral-btn mt-4 flex h-10 w-full items-center justify-center gap-2 text-[13px]"
          aria-live="polite"
        >
          <Copy className="h-4 w-4" /> {copied ? "Copied" : "Copy link"}
        </button>
      </div>
    </Dialog>
  );
}
