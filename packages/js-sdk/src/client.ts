import { v4 as uuid } from "uuid";
import type { Batch, Rejection } from "./generated/collector.js";
import type { AnalyticsEvent, Context, Properties, Viewport } from "./generated/event.js";
import { fetchTransport, type Transport } from "./transport.js";
import { SCHEMA_VERSION, SDK_VERSION } from "./version.js";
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
}

export interface Client {
  /**
   * Record an event and send it. Resolves once the send has finished, whatever the outcome, and
   * never rejects: analytics must not break the app.
   */
  track(name: string, properties?: Properties): Promise<void>;
}

/** Make a client. With a bad config it warns once and returns a client that sends nothing. */
export function createClient(config: ClientConfig): Client {
  const problem = configProblem(config);
  if (problem) {
    warn(`${problem}, so analytics is turned off.`);
    return { track: () => Promise.resolve() };
  }

  const url = `${config.endpoint.replace(/\/+$/, "")}/v1/batch`;
  const transport = config.transport ?? fetchTransport();
  // Failures warn once per kind, so a collector that's down doesn't flood the console.
  const warnedStatuses = new Set<number>();
  let warnedSendError = false;

  return {
    async track(name, properties = {}) {
      try {
        const batch: Batch = {
          sent_at: new Date().toISOString(),
          events_dropped: 0,
          events: [buildEvent(name, properties)],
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

function buildEvent(name: string, properties: Properties): AnalyticsEvent {
  const context: Context = { sdk_version: SDK_VERSION };
  const viewport = currentViewport();
  if (viewport) context.viewport = viewport;
  return {
    event_id: uuid(),
    name,
    source: "client",
    // Identity and sessions come in a later step.
    user_id: null,
    session_id: null,
    target_type: null,
    target_id: null,
    page: currentPage(),
    timestamp: new Date().toISOString(),
    schema_version: SCHEMA_VERSION,
    context,
    // A copy, so changing the object after track() can't change what was recorded.
    properties: { ...properties },
  };
}

/** The path only: the contract keeps query strings and fragments out of `page`. */
function currentPage(): string | null {
  if (typeof location === "undefined") return null;
  return location.pathname.startsWith("/") ? location.pathname : null;
}

function currentViewport(): Viewport | undefined {
  if (typeof window === "undefined") return undefined;
  return { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) };
}
