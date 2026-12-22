// Browser SDK entry point. The public API (init, identify, track, page, flush, reset)
// arrives in later steps; for now this exposes the contract types generated from schema/.

export type * from "./generated/event.js";
export type * from "./generated/collector.js";
export { fetchTransport } from "./transport.js";
export type { Transport, TransportRequest, TransportResponse } from "./transport.js";

/** The envelope version this SDK sends. */
export const SCHEMA_VERSION = 1 as const;

/** This SDK's version, sent as context.sdk_version. */
export const SDK_VERSION = "0.0.0";
