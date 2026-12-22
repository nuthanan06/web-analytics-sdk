// Test helpers, imported from "web-analytics-sdk/testing". Not part of the browser bundle.

import type { BatchResponse } from "./generated/collector.js";
import type { AnalyticsEvent } from "./generated/event.js";
import type { Transport, TransportRequest, TransportResponse } from "./transport.js";

/** A transport that records every request instead of sending it. */
export interface MemoryTransport extends Transport {
  /** Every request sent, oldest first. */
  readonly requests: readonly TransportRequest[];
  /** The events from every request, oldest first. */
  readonly events: readonly AnalyticsEvent[];
}

/**
 * A fake transport for tests. By default it answers like a collector that accepts everything;
 * pass `respond` to answer differently, e.g. with a 500 or a rejection.
 */
export function memoryTransport(
  respond: (
    request: TransportRequest,
  ) => TransportResponse | Promise<TransportResponse> = acceptAll,
): MemoryTransport {
  const requests: TransportRequest[] = [];
  return {
    requests,
    get events() {
      return requests.flatMap((request) => request.batch.events);
    },
    // async, so a respond that throws becomes a rejected promise, as fetch does on a network
    // error. The record is a copy, so a queue that reuses or empties its arrays can't change it.
    async send(request) {
      requests.push(structuredClone(request));
      return respond(request);
    },
  };
}

function acceptAll(request: TransportRequest): TransportResponse {
  const body: BatchResponse = {
    accepted: request.batch.events.length,
    duplicates: 0,
    rejected: [],
  };
  return { status: 200, body };
}
