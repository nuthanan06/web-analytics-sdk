import type { Batch } from "./generated/collector.js";

/** One POST of a batch to the collector. */
export interface TransportRequest {
  /** The full batch URL: `{endpoint}/v1/batch`. */
  url: string;
  /** Sent as the `X-Write-Key` header. */
  writeKey: string;
  batch: Batch;
}

/** What the collector answered. */
export interface TransportResponse {
  status: number;
  /** The parsed JSON body, or null when there was none or it wasn't JSON. */
  body: unknown;
}

/**
 * How a client sends batches. `send` resolves with whatever status the collector answered,
 * errors included, and rejects only when no answer arrived at all (a network error).
 */
export interface Transport {
  send(request: TransportRequest): Promise<TransportResponse>;
}

/** Sends batches with `fetch`. Pass your own `fetch` to wrap or replace it. */
export function fetchTransport(fetchImpl?: typeof fetch): Transport {
  // Looked up at send time, not bound now, so a fetch polyfilled after init() is still used.
  const doFetch: typeof fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    async send({ url, writeKey, batch }) {
      const response = await doFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Write-Key": writeKey },
        body: JSON.stringify(batch),
      });
      return { status: response.status, body: parseJson(await response.text()) };
    },
  };
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
