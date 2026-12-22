import { v4 as uuid } from "uuid";
import type { Batch } from "./generated/collector.js";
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

  return {
    async track(name, properties = {}) {
      try {
        const batch: Batch = {
          sent_at: new Date().toISOString(),
          events_dropped: 0,
          events: [buildEvent(name, properties)],
        };
        await transport.send({ url, writeKey: config.writeKey, batch });
      } catch {
        // No retries yet: a send that fails is dropped.
      }
    },
  };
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
