// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Download, FileArchive, X } from "lucide-react";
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
    <div data-testid="box-received" className="space-y-4">
      <div className="kz-inset flex items-center gap-3 p-4">
        <Check className="h-6 w-6 shrink-0 text-emerald-400" aria-hidden />
        <div>
          <p data-testid={confirmed ? "box-verified" : undefined} role="status" className="text-base font-medium text-[var(--kz-mist)]">
            {confirmed ? "Received and verified" : "Verified files available"}
          </p>
          <p className="kz-mono mt-1 text-[11px] leading-relaxed text-[var(--kz-ash)]">
            {files.length} file{files.length === 1 ? "" : "s"} · {prettySize(total)}
            {total > 0 && <> · {fmtDuration(view.elapsed)}</>}
            {total > 0 && view.elapsed > 0 && <> · {fmtSpeed(total * 1000 / view.elapsed)}</>}
          </p>
        </div>
      </div>
      <p className="text-sm leading-relaxed text-[var(--kz-ash)]">
        {files.every((file) => file.saved) ? "Saved to the chosen destination."
          : view.downloadRequested ? "Download requested. Check your browser’s downloads or save the file below."
          : "Save the files you want to keep before leaving this page."}
      </p>
      {media.length > 0 && <PhotoGallery items={media} onDownload={(file) => saveBlob(file.blob, file.name)} />}
      <ul className="kz-inset divide-y divide-[var(--kz-hairline)]" aria-label="Verified files">
        {files.map((file) => (
          <li key={file.index} className="flex items-start gap-3 px-3.5 py-3">
            <FileGlyph name={file.name} />
            <div className="min-w-0 flex-1">
              <p className="kz-mono break-all text-[13px] text-[var(--kz-mist)]">{file.name}</p>
              <p className="kz-mono mt-1 text-xs text-[var(--kz-ash)]">{prettySize(file.size)}</p>
              <details className="mt-1 text-xs text-[var(--kz-ash)]">
                <summary className="cursor-pointer">SHA-256 checksum</summary>
                <code className="mt-2 block select-all break-all">{file.digest}</code>
              </details>
            </div>
            <button type="button" onClick={() => saveBlob(file.blob, file.name)} data-testid="box-save"
              className="kz-ghost-btn flex shrink-0 cursor-pointer items-center gap-1 self-center rounded-lg p-2 text-xs"
              aria-label={`Save ${file.name}`}>
              <Download className="h-4 w-4" /> Save
            </button>
          </li>
        ))}
      </ul>
      {canZip(files) && (
        progress === null ? (
          <button onClick={archive} data-testid="box-zip"
            className="kz-neutral-btn flex h-11 w-full cursor-pointer items-center justify-center gap-2 text-sm">
            <FileArchive className="h-4 w-4" /> Download ZIP
          </button>
        ) : (
          <button onClick={() => job.current?.abort()} className="kz-neutral-btn flex h-11 w-full items-center justify-center gap-2 text-sm">
            <X className="h-4 w-4" /> Cancel ZIP · {progress}%
          </button>
        )
      )}
      <button onClick={release} className="kz-ghost-btn flex w-full items-center justify-center gap-2 p-2 text-xs">
        Release files from this tab
      </button>
    </div>
  );
}
