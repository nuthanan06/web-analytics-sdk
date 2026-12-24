import type { Batch } from "./generated/collector.js";

/** One POST of a batch to the collector. */
export interface TransportRequest {
  /** The full batch URL: `{endpoint}/v1/batch`. */
  url: string;
  /** Sent as the `X-Write-Key` header. */
  writeKey: string;
  batch: Batch;
  /**
   * The page is closing: send with fetch `keepalive`, so the request outlives it. Browsers cap
   * such bodies at 64 KB, so the queue keeps them under 60 KB.
   */
  keepalive?: boolean;
}

/** What the collector answered. */
export interface TransportResponse {
  status: number;
  /** The parsed JSON body, or null when there was none or it wasn't JSON. */
  body: unknown;
  /** From a Retry-After header, in seconds, when there was a readable one. */
  retryAfter?: number;
}

/**
 * How a client sends batches. `send` resolves with whatever status the collector answered,
 * errors included, and rejects only when no answer arrived at all (a network error or timeout).
 */
export interface Transport {
  send(request: TransportRequest): Promise<TransportResponse>;
}

/**
 * The options of every request the SDK sends itself, so the fetch plugin can leave them out:
 * reporting its own failed sends would send more events about them.
 */
export const sdkRequests = new WeakSet<RequestInit>();

/** fetchTransport gives up on a request after this long, so a hung connection can be retried. */
export const TIMEOUT_MS = 10_000;

/** Sends batches with `fetch`. Pass your own `fetch` to wrap or replace it. */
export function fetchTransport(fetchImpl?: typeof fetch): Transport {
  // Looked up at send time, not bound now, so a fetch polyfilled after init() is still used.
  const doFetch: typeof fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    async send({ url, writeKey, batch, keepalive }) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`no answer within ${String(TIMEOUT_MS / 1000)} seconds`));
      }, TIMEOUT_MS);
      try {
        const init: RequestInit = {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Write-Key": writeKey },
          body: JSON.stringify(batch),
          signal: controller.signal,
          ...(keepalive ? { keepalive: true } : {}),
        };
        sdkRequests.add(init);
        const response = await doFetch(url, init);
        const body = parseJson(await response.text());
        const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
        return retryAfter === undefined
          ? { status: response.status, body }
          : { status: response.status, body, retryAfter };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Retry-After is either whole seconds or an HTTP date. Anything else is ignored. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  // An HTTP date always has letters (a day, a month, GMT). Date.parse alone reads "-3" as a date.
  const date = /[a-z]/i.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
