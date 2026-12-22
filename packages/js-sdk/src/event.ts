import { v4 as uuid } from "uuid";
import type { AnalyticsEvent, Context, Properties, Traits, Viewport } from "./generated/event.js";
import { wellFormed } from "./checks.js";
import { SCHEMA_VERSION, SDK_VERSION } from "./version.js";

/** What was acted on: a type like "delegate" and that thing's ID, never a name or email. */
export interface Target {
  type: string;
  id: string;
}

/** What the client knows when an event is tracked. */
export interface EventState {
  userId: string | null;
  sessionId: string;
  traits: Traits | undefined;
  appVersion: string | undefined;
}

/**
 * Build the full envelope around what the app passed to track(). Every string the app passed in
 * goes through wellFormed(), so half an emoji can't make the collector reject the whole batch.
 */
export function buildEvent(
  name: string,
  properties: Properties,
  target: Target | undefined,
  eventState: EventState,
): AnalyticsEvent {
  const context: Context = { sdk_version: SDK_VERSION };
  if (eventState.appVersion !== undefined) context.app_version = wellFormed(eventState.appVersion);
  const viewport = currentViewport();
  if (viewport) context.viewport = viewport;
  if (eventState.traits) {
    const { role } = eventState.traits;
    context.traits = role === undefined ? {} : { role: wellFormed(role) };
  }
  return {
    event_id: uuid(),
    name,
    source: "client",
    user_id: eventState.userId === null ? null : wellFormed(eventState.userId),
    session_id: eventState.sessionId,
    target_type: target ? wellFormed(target.type) : null,
    target_id: target ? wellFormed(target.id) : null,
    page: currentPage(),
    timestamp: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    context,
    properties: definedProperties(properties),
  };
}

/**
 * A copy, so changing the object after track() can't change what was recorded, without keys set
 * to undefined: apps calling from JavaScript pass them, and JSON would drop them anyway.
 */
function definedProperties(properties: Properties): Properties {
  return Object.fromEntries(
    Object.entries(properties as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, typeof value === "string" ? wellFormed(value) : value]),
  ) as Properties;
}

/** The path only: the contract keeps query strings and fragments out of `page`. */
function currentPage(): string | null {
  if (typeof location === "undefined") return null;
  const path = location.pathname;
  return path.startsWith("/") && path.length <= 1024 ? path : null;
}

function currentViewport(): Viewport | undefined {
  if (typeof window === "undefined") return undefined;
  return { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) };
}
