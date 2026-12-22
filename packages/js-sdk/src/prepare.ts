// Everything track() does before sending, as a short list of small steps. The result is an event
// ready to send, or undefined when it must be dropped. Each step warns about what it changed.

import { containsEmail, isStringOfLength } from "./checks.js";
import { buildEvent, type EventState, type Target } from "./event.js";
import type { AnalyticsEvent, Properties } from "./generated/event.js";
import { removePersonalData } from "./personal-data.js";
import { trackProblem } from "./shape.js";
import type { WarnOncePerKey } from "./warn.js";

/** What the app passed to track(). It comes from JavaScript, so it's checked, not trusted. */
export interface TrackCall {
  name: string;
  properties: Properties;
  target: Target | null | undefined;
}

/** What the steps need from the client. */
export interface PrepareContext {
  /** The user, traits, app version and session. Read only when the event is built. */
  eventState: () => EventState;
  warnOnce: WarnOncePerKey;
}

export function prepareEvent(call: TrackCall, client: PrepareContext): AnalyticsEvent | undefined {
  if (!checkShape(call, client)) return undefined;
  const target = checkedTarget(call.target, client);
  const event = buildEvent(call.name, call.properties, target, client.eventState());
  removePersonalData(event, client.warnOnce);
  return checkSize(event, client) ? event : undefined;
}

/** The collector rejects a bigger event, counted in UTF-8 bytes of compact JSON. */
export const MAX_EVENT_BYTES = 32 * 1024;
const utf8 = new TextEncoder();

/** An event's size as the collector counts it: compact JSON, in UTF-8 bytes. */
export function eventBytes(event: AnalyticsEvent): number {
  return utf8.encode(JSON.stringify(event)).length;
}

/** Drop an event the collector would reject for its name or properties. */
function checkShape(call: TrackCall, client: PrepareContext): boolean {
  const problem = trackProblem(call.name, call.properties);
  if (problem) client.warnOnce(`shape:${problem}`, `track() was dropped: ${problem}.`);
  return problem === undefined;
}

/**
 * The target to send, or undefined when there's none. A target that would break the schema is
 * left out and the event is still sent, with one warning per client. A null target means none.
 */
function checkedTarget(
  target: Target | null | undefined,
  client: PrepareContext,
): Target | undefined {
  if (target === undefined || target === null) return undefined;
  const { type, id } = target as { type?: unknown; id?: unknown };
  const problem =
    typeof type !== "string" || type.length > 64 || !/^[a-z][a-z0-9_]*$/.test(type)
      ? "target.type must be snake_case, up to 64 characters (e.g. delegate)"
      : !isStringOfLength(id, 1, 128)
        ? "target.id must be a string of 1 to 128 characters"
        : containsEmail(id)
          ? "target.id contains an email; pass the thing's ID, never a name or email"
          : undefined;
  if (problem === undefined) return { type: type as string, id: id as string };
  client.warnOnce("target", `track() was sent without its target: ${problem}.`);
  return undefined;
}

/** Drop an event the collector would reject for its size. Runs last, after emails are removed. */
function checkSize(event: AnalyticsEvent, client: PrepareContext): boolean {
  const bytes = eventBytes(event);
  if (bytes <= MAX_EVENT_BYTES) return true;
  client.warnOnce(
    `size:${event.name}`,
    `${event.name} was dropped: it's ${String(bytes)} bytes, over the collector's limit of ${String(MAX_EVENT_BYTES)}. Send fewer or shorter properties.`,
  );
  return false;
}
