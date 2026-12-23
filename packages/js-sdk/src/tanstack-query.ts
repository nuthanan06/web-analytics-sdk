// TanStack Query: one query_completed per fetch, from the query cache's own events. Imported from
// "web-analytics-sdk/tanstack-query"; @tanstack/query-core is an optional peer dependency, and
// only its types are used, so nothing from it is loaded at runtime.

import type { QueryCacheNotifyEvent, QueryClient } from "@tanstack/query-core";
import type { Client } from "./client.js";
import { track as trackOnDefaultClient } from "./default-client.js";

type AnyQuery = QueryCacheNotifyEvent["query"];

export interface InstrumentQueriesOptions {
  /** The client to send with. Defaults to the one init() set up. */
  client?: Pick<Client, "track">;
}

/**
 * Send query_completed each time a query in `queryClient` fetches: once per fetch, retries
 * included, and never for cache hits or setQueryData(). Returns a function that stops it.
 */
export function instrumentQueries(
  queryClient: QueryClient,
  { client }: InstrumentQueriesOptions = {},
): () => void {
  const track: Client["track"] = client
    ? (name, properties, options) => {
        client.track(name, properties, options);
      }
    : trackOnDefaultClient;
  // When each query's current fetch started. A Query object lives as long as its cache entry.
  const started = new WeakMap<AnyQuery, number>();

  const onEvent = (event: QueryCacheNotifyEvent) => {
    if (event.type !== "updated") return;
    const { query, action } = event;
    switch (action.type) {
      case "fetch":
        // Dispatched once per fetch, as it starts; retries only dispatch "failed".
        started.set(query, now());
        return;
      case "success":
        // setQueryData() dispatches a manual success, even while a fetch is running.
        if (!action.manual) finish(query, "success", action.data);
        return;
      case "error":
        // A cancelled fetch didn't complete. (One cancelled with revert dispatches no error.)
        if (isCancelled(action.error)) started.delete(query);
        else finish(query, "error", undefined);
        return;
      default:
        return;
    }
  };

  const finish = (query: AnyQuery, status: "success" | "error", data: unknown) => {
    const start = started.get(query);
    if (start === undefined) return;
    started.delete(query);
    const key: unknown = query.queryKey;
    const first: unknown = Array.isArray(key) ? key[0] : undefined;
    track("query_completed", {
      query: typeof first === "string" ? first : null,
      status,
      duration_ms: Math.round(now() - start),
      row_count: Array.isArray(data) ? data.length : null,
    });
  };

  try {
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      try {
        onEvent(event);
      } catch {
        // Never let analytics break the app's queries.
      }
    });
    return () => {
      unsubscribe();
    };
  } catch {
    return () => undefined;
  }
}

/** query-core's CancelledError, recognised by shape so the module isn't needed at runtime. */
function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.message === "CancelledError" && "revert" in error;
}

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}
