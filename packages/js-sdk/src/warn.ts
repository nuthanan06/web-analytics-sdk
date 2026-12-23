/** Warnings go to the console with a prefix, so they're easy to find. The SDK never throws. */
export function warn(message: string): void {
  console.warn(`[web-analytics-sdk] ${message}`);
}

const warnedOnce = new Set<string>();

/**
 * Warn the first time a message comes up on this page, and stay quiet after. For setup problems,
 * which repeat each time init() runs again (React Strict Mode runs effects twice).
 */
export function warnOncePerPage(message: string): void {
  if (warnedOnce.has(message)) return;
  warnedOnce.add(message);
  warn(message);
}

/** Warns once per key, for one client: a repeated problem shouldn't flood the console. */
export type WarnOncePerKey = (key: string, message: string) => void;

export function createWarnOncePerKey(): WarnOncePerKey {
  const warned = new Set<string>();
  return (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(message);
  };
}
