// SPDX-License-Identifier: MPL-2.0

/** Do not announce success when permission is denied or Clipboard is unsupported. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // A native dialog is usable above the QR/rules dialogs, including on mobile.
    const dialog = document.createElement("dialog");
    dialog.className = "kz-key m-auto w-[min(90vw,28rem)] p-5 text-[var(--kz-mist)] backdrop:bg-black/75";
    dialog.setAttribute("aria-label", "Copy manually");
    const explanation = document.createElement("p");
    explanation.textContent = "Clipboard unavailable. Select and copy the text below.";
    const field = document.createElement("textarea");
    field.readOnly = true;
    field.value = text;
    field.rows = text.includes("\n") ? 8 : 3;
    field.setAttribute("aria-label", "Text to copy");
    field.className = "kz-inset kz-mono my-4 w-full resize-y p-3 text-sm";
    field.onfocus = () => field.select();
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.className = "kz-neutral-btn h-9 w-full";
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.append(explanation, field, close);
    document.body.append(dialog);
    dialog.showModal();
    field.focus();
    field.select();
    return false;
  }
}
