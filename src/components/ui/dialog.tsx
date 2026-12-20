// SPDX-License-Identifier: MPL-2.0
"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

const controls = "button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex='-1'])";

/** Mount only when open. Native modal semantics also make the rest of the page inert. */
export function Dialog({
  label,
  children,
  onClose,
  className = "items-center justify-center p-4",
}: {
  label: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const origin = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    el.showModal();
    return () => {
      el.close();
      document.body.style.overflow = overflow;
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    };
  }, []);

  if (typeof document === "undefined") return null;
  return createPortal(
    <dialog
      ref={panel}
      aria-label={label}
      aria-modal="true"
      className={`fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-auto border-0 bg-transparent text-[var(--kz-mist)] open:flex backdrop:bg-black/75 ${className}`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => { pressedBackdrop.current = event.target === event.currentTarget; }}
      onClick={(event) => {
        // Selecting text and releasing outside the panel also ends in a backdrop click.
        if (event.target === event.currentTarget && pressedBackdrop.current) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.defaultPrevented) return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(controls))
          .filter((item) => item.tabIndex >= 0 && item.getClientRects().length > 0);
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      {children}
    </dialog>,
    document.body,
  );
}
