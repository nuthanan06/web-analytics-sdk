// Builds properties that make an event exactly a given size, the way the collector counts it.

import { buildEvent, type EventState } from "../src/event.js";
import type { Properties } from "../src/index.js";
import { eventBytes } from "../src/prepare.js";

/** What a fresh client knows: no user, traits or app version. IDs have a fixed length. */
export const freshState: EventState = {
  userId: null,
  sessionId: "8f14e45f-ceea-4e7a-8b7c-1d2b3c4d5e6f",
  traits: undefined,
  appVersion: undefined,
};

/** The size of a note_saved event with these properties, sent by a fresh client. */
export function sizeWith(properties: Properties): number {
  return eventBytes(buildEvent("note_saved", properties, undefined, freshState));
}

/**
 * Properties that make a note_saved event from a fresh client exactly `bytes` long: mostly `fill`
 * (to test how its characters are counted), then ASCII padding, one byte a character.
 */
export function propertiesOfSize(bytes: number, fill: string): Record<string, string> {
  const properties: Record<string, string> = {};
  const remaining = () => bytes - sizeWith(properties);
  for (let i = 0; remaining() > 3000; i++) {
    properties[`f${String(i)}`] = fill.repeat(Math.floor(1000 / fill.length));
  }
  for (let i = 0; remaining() > 1000; i++) properties[`x${String(i)}`] = "x".repeat(900);
  properties.pad = "";
  properties.pad = "x".repeat(remaining());
  if (sizeWith(properties) !== bytes)
    throw new Error(`couldn't make an event of ${String(bytes)} bytes`);
  return properties;
}
