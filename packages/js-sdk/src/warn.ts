/** Warnings go to the console with a prefix, so they're easy to find. The SDK never throws. */
export function warn(message: string): void {
  console.warn(`[web-analytics-sdk] ${message}`);
}
