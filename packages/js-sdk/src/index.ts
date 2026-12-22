// Browser SDK entry point. More of the public API (page, flush) arrives in later steps.

export type * from "./generated/event.js";
export type * from "./generated/collector.js";
export { createClient, noopClient } from "./client.js";
export type { Client, ClientConfig, TrackOptions } from "./client.js";
export { identify, init, reset, track } from "./default-client.js";
export type { Target } from "./event.js";
export { fetchTransport } from "./transport.js";
export type { Transport, TransportRequest, TransportResponse } from "./transport.js";
export { SCHEMA_VERSION, SDK_VERSION } from "./version.js";
