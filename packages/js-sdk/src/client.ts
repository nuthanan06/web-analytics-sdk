import { containsEmail, isStringOfLength } from "./checks.js";
import { buildEvent, type EventState, type Target } from "./event.js";
import type { Batch, Rejection } from "./generated/collector.js";
import type { Properties, Traits } from "./generated/event.js";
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
  /** On sign-out: forget the user and their traits. */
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
  const eventState: EventState = {
    userId: null,
    traits: undefined,
    appVersion: checkedAppVersion(config),
  };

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
      const sameUser = userId === eventState.userId;
      eventState.userId = userId;
      // Traits replace the old ones; identifying the same user again without traits keeps them.
      eventState.traits =
        traits === undefined && sameUser ? eventState.traits : checkedTraits(traits);
    },

    reset() {
      eventState.userId = null;
      eventState.traits = undefined;
    },

    async track(name, properties = {}, options = {}) {
      try {
        const batch: Batch = {
          sent_at: new Date().toISOString(),
          events_dropped: 0,
          events: [buildEvent(name, properties, options.target, eventState)],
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

/** Only the allowed traits, and only valid values: role, 1 to 64 characters. */
function checkedTraits(traits: Traits | undefined): Traits | undefined {
  if (traits === undefined) return undefined;
  const { role } = traits as { role?: unknown };
  if (role === undefined) return undefined;
  if (isStringOfLength(role, 1, 64)) return { role };
  warn("identify() traits.role must be 1 to 64 characters, so it was left out.");
  return undefined;
}
