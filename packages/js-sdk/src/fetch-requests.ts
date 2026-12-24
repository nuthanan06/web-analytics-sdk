// api_request_failed and api_request_slow: the app's own fetch calls that fail (status 400 and
// up, or no answer) or take over 2 seconds. fetch is wrapped once per page; the wrapper returns
// the very promise the browser's fetch returns, so the app sees no difference.

import { containsEmail } from "./checks.js";
import { decodePath } from "./personal-data.js";
import type { Plugin, PluginContext } from "./plugins.js";
import { sdkRequests } from "./transport.js";

/** A request that takes longer than this is slow. */
export const SLOW_REQUEST_MS = 2000;

interface Finished {
  endpoint: string;
  method: string;
  /** Null when no answer came: a network error. */
  status: number | null;
  durationMs: number;
}

const listeners = new Set<(request: Finished) => void>();
let fetchWrapped = false;

export const fetchRequests: Plugin = (context) => {
  const onRequest = (request: Finished) => {
    report(context, request);
  };
  wrapFetch();
  listeners.add(onRequest);
  return () => {
    listeners.delete(onRequest);
  };
};

function report(context: PluginContext, { endpoint, method, status, durationMs }: Finished): void {
  const properties = { endpoint, method, status_code: status, duration_ms: durationMs };
  if (status === null || status >= 400) context.track("api_request_failed", properties);
  else if (durationMs > SLOW_REQUEST_MS) context.track("api_request_slow", properties);
}

/**
 * The path of a request URL, with IDs taken out so requests group by endpoint: segments that
 * are numbers, UUIDs or hold an email become :id. Only http(s) URLs have one; null otherwise.
 */
export function endpointOf(url: string, base: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const path = parsed.pathname
    .split("/")
    .map((segment) => (isId(segment) ? ":id" : segment))
    .join("/");
  return path.length > 1024 ? `${path.slice(0, 1021)}...` : path;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isId(segment: string): boolean {
  return /^\d+$/.test(segment) || UUID.test(segment) || containsEmail(decodePath(segment));
}

type Fetch = typeof fetch;

function wrapFetch(): void {
  if (fetchWrapped || typeof globalThis.fetch !== "function") return;
  fetchWrapped = true;
  const original = globalThis.fetch;
  globalThis.fetch = function (this: unknown, ...args: Parameters<Fetch>): ReturnType<Fetch> {
    const started = now();
    // Called as the app called it; the app gets this exact promise back.
    const result = original.apply(this, args);
    if (listeners.size > 0) watch(result, args, started);
    return result;
  };
}

/** Report how a request ended, without touching the promise the app holds. */
function watch(result: Promise<Response>, [input, init]: Parameters<Fetch>, started: number) {
  let request: { endpoint: string; method: string } | undefined;
  let signal: AbortSignal | null | undefined;
  try {
    if (init && sdkRequests.has(init)) return;
    request = describe(input, init);
    signal = signalOf(input, init);
  } catch {
    return;
  }
  if (!request) return;
  const { endpoint, method } = request;
  const finish = (status: number | null) => {
    const finished = { endpoint, method, status, durationMs: Math.round(now() - started) };
    for (const listener of listeners) {
      try {
        listener(finished);
      } catch {
        // Analytics never breaks the app's requests.
      }
    }
  };
  // A second chain on the same promise: the app's own handlers see exactly what they would have.
  result.then(
    (response) => {
      finish(response.status);
    },
    (error: unknown) => {
      // The app cancelled it on purpose; that's not a failure. abort(reason) rejects with the
      // reason rather than an AbortError, so the signal says it too. A timeout is a failure.
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      if (!isAbort(error) && (!signal?.aborted || timedOut)) finish(null);
    },
  );
}

function describe(
  input: Parameters<Fetch>[0],
  init: Parameters<Fetch>[1],
): { endpoint: string; method: string } | undefined {
  const isRequest = typeof input === "object" && !(input instanceof URL);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const endpoint = endpointOf(
    url,
    typeof location === "undefined" ? "http://localhost/" : location.href,
  );
  if (endpoint === null) return undefined;
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
  return { endpoint, method: method.slice(0, 16) };
}

/** The signal the request was made with: init's, or else the Request's own. */
function signalOf(
  input: Parameters<Fetch>[0],
  init: Parameters<Fetch>[1],
): AbortSignal | null | undefined {
  if (init?.signal !== undefined) return init.signal;
  return typeof input === "object" && !(input instanceof URL) ? input.signal : undefined;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}
