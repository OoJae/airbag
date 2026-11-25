"use client";

import { useSyncExternalStore } from "react";

const noop = () => () => {};

/**
 * Reads a browser-only value (localStorage, URL) after hydration without a setState-in-effect.
 * The server snapshot is `serverValue`; the client snapshot must be a primitive or stable value.
 */
export function useClientValue<T>(read: () => T, serverValue: T): T {
  return useSyncExternalStore(noop, read, () => serverValue);
}
