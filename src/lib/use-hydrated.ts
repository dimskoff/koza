// SPDX-License-Identifier: MPL-2.0
"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const hydrated = () => true;
const renderedOnServer = () => false;

/** Keep inputs inert until React can receive their events. */
export function useHydrated(): boolean {
  return useSyncExternalStore(subscribe, hydrated, renderedOnServer);
}
