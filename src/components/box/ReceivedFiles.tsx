// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Download, FileArchive, X } from "lucide-react";
import { toast } from "sonner";
import { fmtDuration, fmtSpeed, prettySize } from "./lib";
import { isPreviewable, PhotoGallery } from "./PhotoGallery";
import { FileGlyph } from "./visuals";
import { saveBlob } from "./webrtc";
import { canZip } from "./zip";
import { zipInBackground } from "./zip-job";
import type { ReceiverView } from "./receiver-session";

export function ReceivedFiles({ view, code, release }: {
  view: ReceiverView;
  code: string;
  release: () => void;
}) {
  const files = view.received;
  const media = files.filter((file) => isPreviewable(file.name, file.type));
  const [progress, setProgress] = useState<number | null>(null);
  const job = useRef<AbortController | null>(null);
  const total = files.reduce((n, file) => n + file.size, 0);
  const confirmed = view.stage === "done";

  useEffect(() => () => {
    job.current?.abort();
    job.current = null;
  }, []);

  const archive = async () => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setProgress(0);
    try {
      const zip = await zipInBackground(files.map(({ name, blob }) => ({ name, blob })), {
        signal: controller.signal,
        onProgress: (fraction) => { if (!controller.signal.aborted) setProgress(Math.round(fraction * 100)); },
      });
      if (!controller.signal.aborted) saveBlob(zip, "koza-" + code + ".zip");
    } catch (error) {
      if (!controller.signal.aborted) toast.error(error instanceof Error ? error.message : "The archive could not be created.");
    } finally {
      if (job.current === controller) {
        job.current = null;
        setProgress(null);
      }
    }
  };

  return (
    <div data-testid="box-received" className="space-y-5">
      <div className="flex items-center gap-3">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-emerald-400/10">
          <Check className="size-6 text-emerald-300" strokeWidth={2.25} aria-hidden />
        </div>
        <div>
          <p data-testid={confirmed ? "box-verified" : undefined} role="status" className="text-base font-semibold text-[var(--kz-mist)]">
            {confirmed ? "Received and verified" : "Verified files available"}
          </p>
          <p className="mt-1 text-[13px] leading-5 text-[var(--kz-ash)] tabular-nums">
            {files.length} file{files.length === 1 ? "" : "s"} · {prettySize(total)}
            {total > 0 && <> · {fmtDuration(view.elapsed)}</>}
            {total > 0 && view.elapsed > 0 && <> · {fmtSpeed(total * 1000 / view.elapsed)}</>}
          </p>
        </div>
      </div>
      <p className="text-sm leading-relaxed text-[var(--kz-ash)]">
        {files.every((file) => file.saved) ? "Saved to the chosen destination."
          : files.length === 1 ? "Save the file before leaving this page."
          : "Save the files you want to keep before leaving this page."}
      </p>
      {media.length > 0 && <PhotoGallery items={media} onDownload={(file) => saveBlob(file.blob, file.name)} />}
      <ul className="divide-y divide-[var(--kz-hairline)] border-y border-[var(--kz-hairline)]" aria-label="Verified files">
        {files.map((file) => (
          <li key={file.index} className="py-3">
            <div className="flex items-center gap-3">
              <FileGlyph name={file.name} />
              <div className="min-w-0 flex-1">
                <p dir="auto" className="text-[15px] font-medium [overflow-wrap:anywhere]">{file.name}</p>
                <p className="kz-mono mt-0.5 text-[13px] text-[var(--kz-ash)]">{prettySize(file.size)}</p>
              </div>
              <button type="button" onClick={() => saveBlob(file.blob, file.name)} data-testid="box-save"
                className={`${files.length === 1 && !file.saved ? "kz-cta" : "kz-ghost-btn"} flex h-11 shrink-0 cursor-pointer items-center justify-center gap-2 px-3 text-sm font-medium`}
                aria-label={`Save ${file.saved ? "a copy of " : ""}${file.name}`}>
                <Download className="size-[18px]" aria-hidden /> {file.saved ? "Save a copy" : "Save"}
              </button>
            </div>
            <details className="group mt-1 text-[13px] text-[var(--kz-ash)]">
              <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 rounded-lg px-1 hover:text-[var(--kz-mist)] sm:ml-12">
                <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden />
                SHA-256 checksum
              </summary>
              <code className="kz-mono block select-all break-all rounded-lg bg-white/[0.045] p-3">{file.digest}</code>
            </details>
          </li>
        ))}
      </ul>
      {canZip(files) && (
        progress === null ? (
          <button onClick={archive} data-testid="box-zip"
            className={`${files.length > 1 ? "kz-cta h-12" : "kz-ghost-btn h-11"} flex w-full cursor-pointer items-center justify-center gap-2 text-[15px]`}>
            <FileArchive className="h-4 w-4" /> Download ZIP
          </button>
        ) : (
          <button onClick={() => job.current?.abort()} className="kz-neutral-btn flex h-11 w-full items-center justify-center gap-2 text-sm">
            <X className="h-4 w-4" /> Cancel ZIP · {progress}%
          </button>
        )
      )}
      <button onClick={release} className="kz-ghost-btn flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 p-2 text-sm">
        Release files from this tab
      </button>
    </div>
  );
}
