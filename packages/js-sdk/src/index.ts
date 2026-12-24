// Browser SDK entry point. More of the public API (page) arrives in later steps.

export type * from "./generated/event.js";
export type * from "./generated/collector.js";
export { createClient, noopClient } from "./client.js";
export type { Client, ClientConfig, TrackOptions } from "./client.js";
export { flush, identify, init, reset, track } from "./default-client.js";
export type { Target } from "./event.js";
export type { Plugin, PluginContext } from "./plugins.js";
export { fetchTransport } from "./transport.js";
export type { Transport, TransportRequest, TransportResponse } from "./transport.js";
export { SCHEMA_VERSION, SDK_VERSION } from "./version.js";
