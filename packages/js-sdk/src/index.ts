// Browser SDK entry point. More of the public API (identify, page, flush, reset) arrives in
// later steps.

export type * from "./generated/event.js";
export type * from "./generated/collector.js";
export { createClient } from "./client.js";
export type { Client, ClientConfig } from "./client.js";
export { init, track } from "./default-client.js";
export { fetchTransport } from "./transport.js";
export type { Transport, TransportRequest, TransportResponse } from "./transport.js";
export { SCHEMA_VERSION, SDK_VERSION } from "./version.js";
