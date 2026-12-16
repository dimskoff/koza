// SPDX-License-Identifier: MPL-2.0
"use client";

import { KozaToaster } from "../KozaToaster";
import { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import samples from "@/lib/api-samples.json";
import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown, Copy, Terminal } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { getSite } from "@/lib/site";
import { KozaFooter, KozaNav } from "./Sections";
import { PageArrival } from "../PageGhost";

interface Endpoint {
  id: string;
  method: "GET" | "POST" | "DELETE";
  path: string;
  summary: string;
  request: string;
  response: string;
  status: string;
}

const SITE = getSite();
const BASE = `${SITE.baseUrl}/api/v1`;
const curl = "curl --fail-with-body --silent --show-error";
const format = (data: unknown) => JSON.stringify(data, null, 2);
const post = (path: string, data: unknown) =>
  `${curl} "${BASE}${path}" \\\n  -H 'content-type: application/json' \\\n  --data '${JSON.stringify(data)}'`;

const SHORTENER: Endpoint[] = [
  {
    id: "shorten", method: "POST", path: "/shorten", summary: "Create a protected link",
    request: post("/shorten", samples.shorten),
    response: format({ link: { slug: samples.shorten.slug, url: samples.shorten.url,
      short_url: SITE.baseUrl + "/" + samples.shorten.slug, password: true, clicks: 0 } }),
    status: "201",
  },
  {
    id: "link-get", method: "GET", path: "/links/{slug}", summary: "Inspect link metadata",
    request: `${curl} "${BASE}/links/${samples.shorten.slug}"`,
    response: format({ link: { slug: samples.shorten.slug, url: null, password: true, clicks: 0 } }),
    status: "200",
  },
  {
    id: "link-unlock", method: "POST", path: "/links/{slug}/unlock", summary: "Unlock a simple password link",
    request: post("/links/" + samples.shorten.slug + "/unlock", { password: samples.shorten.password }),
    response: format({ url: samples.shorten.url, unlocked: true }),
    status: "200",
  },
  {
    id: "rules", method: "POST", path: "/shorten", summary: "Add a URL parameter rule",
    request: post("/shorten", samples.rules),
    response: format({ link: { slug: samples.rules.slug, rules: 1 } }),
    status: "201",
  },
  {
    id: "resolve", method: "POST", path: "/links/{slug}/resolve", summary: "Resolve a visitor’s rules",
    request: post("/links/" + samples.rules.slug + "/resolve", samples.resolve),
    response: format({ decision: { type: "redirect", url: samples.rules.rules[0].then.url } }),
    status: "200",
  },
];

const sampleRoom = { code: "K7RXT5", url: SITE.boxUrl + "/r/K7RXT5", password: true,
  transport: "auto", file_count: 1, total_size: samples.room.files[0].size };
const BOX: Endpoint[] = [
  {
    id: "room-create", method: "POST", path: "/box/rooms", summary: "Create a file offer",
    request: `ROOM=$(${post("/box/rooms", samples.room)}) || exit 1
CODE=$(printf '%s' "$ROOM" | node -pe 'JSON.parse(require("fs").readFileSync(0)).room.code')
SENDER_TOKEN=$(printf '%s' "$ROOM" | node -pe 'JSON.parse(require("fs").readFileSync(0)).sender_token')
printf '%s\\n' "$CODE"`,
    response: format({ room: { ...sampleRoom, files: samples.room.files, expires_at: "2026-12-16T13:00:00.000Z" },
      sender_token: "<keep private>" }),
    status: "201",
  },
  {
    id: "room-get", method: "GET", path: "/box/rooms/{code}", summary: "Inspect a locked offer",
    request: `${curl} "${BASE}/box/rooms/$CODE"`,
    response: format({ room: { ...sampleRoom, files: [], fingerprint: null } }),
    status: "200",
  },
  {
    id: "room-unlock", method: "POST", path: "/box/rooms/{code}/unlock", summary: "Read a protected manifest",
    request: post("/box/rooms/$CODE/unlock", { password: samples.room.password }),
    response: format({ room: { ...sampleRoom, files: samples.room.files }, receiver_token: "<single-use>" }),
    status: "200",
  },
  {
    id: "room-delete", method: "DELETE", path: "/box/rooms/{code}", summary: "Close a room",
    request: `${curl} -X DELETE "${BASE}/box/rooms/$CODE" \\\n  -H "x-koza-token: $SENDER_TOKEN"`,
    response: format({ deleted: true, code: sampleRoom.code }),
    status: "200",
  },
];

function MethodBadge({ method }: { method: Endpoint["method"] }) {
  if (method === "GET") {
    return (
      <Badge variant="emerald" className="min-w-[54px] justify-center rounded-md">
        GET
      </Badge>
    );
  }
  if (method === "POST") {
    return (
      <Badge variant="coral" className="min-w-[54px] justify-center rounded-md">
        POST
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" className="min-w-[54px] justify-center rounded-md">
      DEL
    </Badge>
  );
}

function CopyButton({ text, label = "Snippet" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      onClick={async () => {
        window.clearTimeout(timer.current);
        setDone(false);
        if (!await copyText(text)) return;
        setDone(true);
        toast.success(`${label} copied`);
        timer.current = window.setTimeout(() => setDone(false), 1400);
      }}
      className="kz-ghost-btn flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--kz-hairline)] px-2 text-[11px] text-[var(--kz-ash)] hover:text-[var(--kz-mist)]"
      aria-label="Copy code"
    >
      {done ? (
        <>
          <Check className="h-3 w-3 text-emerald-400" />
          <span className="kz-mono text-emerald-400">Copied</span>
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" />
          <span className="kz-mono">Copy</span>
        </>
      )}
    </button>
  );
}

function Tinted({ code }: { code: string }) {
  return (
    <>
      {code.split("\n").map((line, li) => {
        const parts = line.split(/('[^']*'|"[^"]*")/g);
        return (
          <span key={li} className="block">
            {parts.map((part, pi) => {
              if (part.startsWith("'") || part.startsWith('"')) {
                const isKey = /^\s*:/.test(parts[pi + 1] ?? "");
                return (
                  <span
                    key={pi}
                    className={isKey ? "text-[var(--kz-mist)]" : "text-emerald-300/80"}
                  >
                    {part}
                  </span>
                );
              }
              return part.split(/(\s+)/).map((word, wi) => {
                if (/^\s*$/.test(word)) return word;
                const bare = word.replace(/[^a-zA-Z0-9.+-]/g, "");
                let cls = "";
                if (/^-[a-zA-Z-]+$/.test(bare)) cls = "text-[var(--kz-coral)]";
                else if (/^(POST|GET|PUT|PATCH|DELETE)$/.test(bare))
                  cls = "text-[var(--kz-coral)]";
                else if (bare === "curl") cls = "text-[var(--kz-mist)]";
                else if (/^(true|false|null)$/.test(bare) || /^\d/.test(bare))
                  cls = "text-[var(--kz-mist)]";
                return cls ? (
                  <span key={`${pi}.${wi}`} className={cls}>
                    {word}
                  </span>
                ) : (
                  word
                );
              });
            })}
          </span>
        );
      })}
    </>
  );
}

function CodeBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="kz-inset overflow-hidden">
      <div className="flex items-center justify-between border-b border-[var(--kz-hairline)] bg-white/[0.02] px-3 py-1.5">
        <span className="kz-mono text-[10.5px] uppercase tracking-wider text-[var(--kz-smoke)]">
          {label}
        </span>
        <CopyButton text={code} label={label} />
      </div>
      <pre className="kz-mono overflow-x-auto whitespace-pre-wrap break-words px-3.5 py-3 text-[11.5px] leading-[1.7] text-[var(--kz-ash)]">
        <Tinted code={code} />
      </pre>
    </div>
  );
}

function EndpointCard({
  ep,
  open,
  onToggle,
}: {
  ep: Endpoint;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={`kz-edge overflow-hidden transition-colors duration-200 ${
        open ? "border-[rgba(255,99,99,0.28)]" : ""
      }`}
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-white/[0.02]"
        aria-expanded={open}
      >
        <MethodBadge method={ep.method} />
        <span className="kz-mono min-w-0 truncate text-[13px] font-medium text-[var(--kz-mist)]">
          {ep.path}
        </span>
        <span className="ml-auto hidden truncate text-[12px] text-[var(--kz-smoke)] sm:block">
          {ep.summary}
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-[var(--kz-smoke)] transition-transform duration-300 ease-out ${
            open ? "rotate-180 text-[var(--kz-mist)]" : ""
          }`}
        />
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="detail"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: [0.32, 0.72, 0, 1] }}
            className="overflow-hidden"
          >
            <div className="space-y-3 border-t border-[var(--kz-hairline)] p-3.5 sm:p-4">
              <CodeBlock label="request" code={ep.request} />
              <CodeBlock label={`${ep.status} response`} code={ep.response} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export const DOCS_MAIN_CLASS = "mx-auto w-full max-w-xl flex-1 px-4 pt-10 pb-16 sm:pt-14";

/** the docs body — also rendered in ghost mode as this page's skeleton */
export function ApiDocsContent() {
  const [openKoza, setOpenKoza] = useState<string | null>("shorten");
  const [openBox, setOpenBox] = useState<string | null>(null);

  return (
    <>
        <div className="flex flex-col items-center text-center">
          <h1 className="text-balance text-3xl font-medium tracking-[-0.02em] text-[var(--kz-mist)] sm:text-4xl">
            REST{" "}
            <span className="bg-gradient-to-r from-[var(--kz-coral)] to-[#ffb0a6] bg-clip-text text-transparent">
              API
            </span>
            .
          </h1>
          <p className="kz-mono mt-2 text-[12px] text-[var(--kz-smoke)]">
            JSON over HTTP · admin actions require a key
          </p>
        </div>

        {/* Base URL bar */}
        <div className="kz-edge mt-6 flex items-center justify-between gap-3 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Terminal className="h-4 w-4 shrink-0 text-[var(--kz-coral)]" />
            <span className="kz-mono truncate text-[13px] text-[var(--kz-mist)]">
              {BASE}
            </span>
          </div>
          <CopyButton text={BASE} label="Base URL" />
        </div>

        <p className="mt-4 text-sm leading-relaxed text-[var(--kz-ash)]">
          Examples use Bash, curl and Node.js. Run them in order on a test instance.
          Custom slugs must be unique; a second creation returns 409. Responses show selected fields.
          Never put a password, sender token or admin key in the URL.
        </p>

        {/* 01 Shortener */}
        <section className="mt-8">
          <div className="mb-3 flex items-center justify-between px-1">
            <h2 className="kz-mono text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]">
              01 · Shortener
            </h2>
            <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">{SITE.host}</span>
          </div>
          <div className="space-y-2">
            {SHORTENER.map((ep) => (
              <EndpointCard
                key={ep.id}
                ep={ep}
                open={openKoza === ep.id}
                onToggle={() => setOpenKoza(openKoza === ep.id ? null : ep.id)}
              />
            ))}
          </div>
        </section>

        <p className="mt-4 text-sm leading-relaxed text-[var(--kz-ash)]">
          A resolve decision can redirect, block, request a password or show a notice.
          Send the returned token with the password, or with <code>confirm: true</code> only
          after the visitor agrees. Reuse a single <code>visitId</code> UUID for retries of one opening.
        </p>

        {/* 02 Box */}
        <section className="mt-8">
          <div className="mb-3 flex items-center justify-between px-1">
            <h2 className="kz-mono text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]">
              02 · Box
            </h2>
            <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">{SITE.boxHost}</span>
          </div>
          <div className="space-y-2">
            {BOX.map((ep) => (
              <EndpointCard
                key={ep.id}
                ep={ep}
                open={openBox === ep.id}
                onToggle={() => setOpenBox(openBox === ep.id ? null : ep.id)}
              />
            ))}
          </div>
        </section>
        <p className="mt-4 text-sm leading-relaxed text-[var(--kz-ash)]">
          A room stores an offer, not an uploaded file. The sender must stay connected.
          WebSocket joins use the sender token or a one-time receiver token in the message body.
          Use the <code>x-koza-token</code> header to close a room, or <code>x-koza-key</code> for admin actions.
        </p>
    </>
  );
}

export function ApiDocs() {
  return (
    <div className="kz-root flex min-h-dvh flex-col">
      <KozaToaster />
      <KozaNav />
      <PageArrival page="docs">
        <main className={DOCS_MAIN_CLASS}>
          <ApiDocsContent />
        </main>
      </PageArrival>
      <KozaFooter />
    </div>
  );
}
