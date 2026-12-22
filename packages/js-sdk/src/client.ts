import { containsEmail, isStringOfLength } from "./checks.js";
import { buildEvent, type EventState, type Target } from "./event.js";
import type { Batch, Rejection } from "./generated/collector.js";
import type { Properties, Traits } from "./generated/event.js";
import { createSessions } from "./session.js";
import { trackProblem } from "./shape.js";
import { fetchTransport, type Transport } from "./transport.js";
import { warn } from "./warn.js";

export interface ClientConfig {
  /** The collector's base URL, e.g. https://collector.example.com. Batches go to `{endpoint}/v1/batch`. */
  endpoint: string;
  /** Sent as the `X-Write-Key` header. */
  writeKey: string;
  /** How batches are sent. Defaults to `fetch`; tests pass `memoryTransport()` instead. */
  transport?: Transport;
  /** Log every event the collector rejects, with the reason. Off by default. */
  debug?: boolean;
  /** The app's version, sent as context.app_version. 1 to 64 characters. */
  appVersion?: string;
}

export interface TrackOptions {
  /** What the event acted on, e.g. `{ type: "delegate", id: delegate.id }`. */
  target?: Target;
}

export interface Client {
  /**
   * Say who's signed in. Pass the app's own user ID, never an email. Every later event carries
   * it, with the traits in context, until `reset()`.
   */
  identify(userId: string, traits?: Traits): void;
  /**
   * Record an event and send it. Resolves once the send has finished, whatever the outcome, and
   * never rejects: analytics must not break the app.
   */
  track(name: string, properties?: Properties, options?: TrackOptions): Promise<void>;
  /** On sign-out: forget the user and their traits, and start a new session. */
  reset(): void;
}

/** Make a client. With a bad config it warns once and returns a client that sends nothing. */
export function createClient(config: ClientConfig): Client {
  const problem = configProblem(config);
  if (problem) {
    warn(`${problem}, so analytics is turned off.`);
    return { identify: () => undefined, track: () => Promise.resolve(), reset: () => undefined };
  }

  const url = `${config.endpoint.replace(/\/+$/, "")}/v1/batch`;
  const transport = config.transport ?? fetchTransport();
  // Failures warn once per kind, so a collector that's down doesn't flood the console.
  const warnedStatuses = new Set<number>();
  let warnedSendError = false;
  let warnedBadTarget = false;
  const warnedProblems = new Set<string>();
  const identity: Omit<EventState, "sessionId"> = {
    userId: null,
    traits: undefined,
    appVersion: checkedAppVersion(config),
  };
  const sessions = createSessions();

  return {
    identify(userId, traits) {
      if (!isStringOfLength(userId, 1, 128)) {
        warn("identify() needs a user ID of 1 to 128 characters, so it was ignored.");
        return;
      }
      if (containsEmail(userId)) {
        warn("identify() was passed an email; pass the app's own user ID instead. It was ignored.");
        return;
      }
      const sameUser = userId === identity.userId;
      identity.userId = userId;
      // Apps calling from JavaScript may pass null; it means no traits, like undefined.
      const given = (traits as Traits | null | undefined) ?? undefined;
      // Traits replace the old ones; identifying the same user again without traits keeps them.
      identity.traits = given === undefined && sameUser ? identity.traits : checkedTraits(given);
    },

    reset() {
      identity.userId = null;
      identity.traits = undefined;
      sessions.reset();
    },

    async track(name, properties = {}, options = {}) {
      try {
        // Drop an event the collector would reject, instead of sending it.
        const problem = trackProblem(name, properties);
        if (problem) {
          if (!warnedProblems.has(problem)) {
            warnedProblems.add(problem);
            warn(`track() was dropped: ${problem}.`);
          }
          return;
        }
        const target = checkedTarget((options as TrackOptions | null)?.target, (problem) => {
          if (warnedBadTarget) return;
          warnedBadTarget = true;
          warn(`track() was sent without its target: ${problem}.`);
        });
        const batch: Batch = {
          sent_at: new Date().toISOString(),
          events_dropped: 0,
          events: [
            buildEvent(name, properties, target, { ...identity, sessionId: sessions.current() }),
          ],
        };
        const response = await transport.send({ url, writeKey: config.writeKey, batch });
        // No retries yet: whatever went wrong, the event is dropped.
        if (response.status !== 200) {
          if (!warnedStatuses.has(response.status)) {
            warnedStatuses.add(response.status);
            warn(`the collector answered ${String(response.status)}, so the event was dropped.`);
          }
          return;
        }
        if (config.debug) logRejections(batch, response.body);
      } catch (error) {
        if (!warnedSendError) {
          warnedSendError = true;
          warn(`sending failed (${errorMessage(error)}), so the event was dropped.`);
        }
      }
    },
  };
}

function logRejections(batch: Batch, body: unknown): void {
  const names = new Map(batch.events.map((event) => [event.event_id, event.name]));
  for (const { event_id, reason, detail } of rejectionsIn(body)) {
    const name = (event_id !== null && names.get(event_id)) || "an event";
    warn(`the collector rejected ${name}: ${reason} (${detail})`);
  }
}

/** The rejections in a 200 response. The body comes off the network, so check its shape. */
function rejectionsIn(body: unknown): Rejection[] {
  if (typeof body !== "object" || body === null || !("rejected" in body)) return [];
  return Array.isArray(body.rejected) ? body.rejected.filter(isRejection) : [];
}

function isRejection(value: unknown): value is Rejection {
  if (typeof value !== "object" || value === null) return false;
  const { event_id, reason, detail } = value as Partial<Record<keyof Rejection, unknown>>;
  return (
    (typeof event_id === "string" || event_id === null) &&
    typeof reason === "string" &&
    typeof detail === "string"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configProblem(config: ClientConfig): string | undefined {
  // Checked at runtime because the values usually come from environment variables.
  const { endpoint, writeKey } = config as Partial<Record<keyof ClientConfig, unknown>>;
  if (typeof endpoint !== "string" || !/^https?:\/\/[^/]/.test(endpoint)) {
    return "endpoint must be an http(s) URL";
  }
  if (typeof writeKey !== "string" || writeKey === "") return "writeKey is missing";
  return undefined;
}

function checkedAppVersion(config: ClientConfig): string | undefined {
  const { appVersion } = config as { appVersion?: unknown };
  if (appVersion === undefined) return undefined;
  if (isStringOfLength(appVersion, 1, 64)) return appVersion;
  warn("appVersion must be 1 to 64 characters, so events are sent without it.");
  return undefined;
}

/**
 * The target to send, or undefined when there's none. A target that would break the schema is
 * left out (the event is still sent) and reported to `onProblem`. A null target means none.
 */
function checkedTarget(
  target: Target | null | undefined,
  onProblem: (problem: string) => void,
): Target | undefined {
  if (target === undefined || target === null) return undefined;
  const { type, id } = target as { type?: unknown; id?: unknown };
  if (typeof type !== "string" || type.length > 64 || !/^[a-z][a-z0-9_]*$/.test(type)) {
    onProblem("target.type must be snake_case, up to 64 characters (e.g. delegate)");
    return undefined;
  }
  if (!isStringOfLength(id, 1, 128)) {
    onProblem("target.id must be a string of 1 to 128 characters");
    return undefined;
  }
  if (containsEmail(id)) {
    onProblem("target.id contains an email; pass the thing's ID, never a name or email");
    return undefined;
  }
  return { type, id };
}

/** Only the allowed traits, and only valid values: role, 1 to 64 characters. */
function checkedTraits(traits: Traits | undefined): Traits | undefined {
  if (traits === undefined) return undefined;
  if (typeof traits !== "object") {
    warn("identify() traits must be an object like { role }, so they were left out.");
    return undefined;
  }
  const { role } = traits as { role?: unknown };
  if (role === undefined) return undefined;
  if (isStringOfLength(role, 1, 64)) return { role };
  warn("identify() traits.role must be 1 to 64 characters, so it was left out.");
  return undefined;
}
