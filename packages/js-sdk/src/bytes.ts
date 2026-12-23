const utf8 = new TextEncoder();

/** A value's size as the collector counts it: compact JSON, in UTF-8 bytes. */
export function jsonBytes(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).length;
}
