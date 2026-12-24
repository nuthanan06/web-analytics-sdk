import { containsEmail, isStringOfLength } from "./checks.js";
import { checkConfig } from "./config.js";
import type { EventState, Target } from "./event.js";
import type { Batch, Rejection } from "./generated/collector.js";
import type { Properties, Traits } from "./generated/event.js";
import { AUTOCAPTURE_PLUGINS } from "./autocapture.js";
import { startPlugins, type Plugin } from "./plugins.js";
import { createSessions } from "./session.js";
import { createQueueStore } from "./storage.js";
import { prepareEvent } from "./prepare.js";
import { createQueue, type SendBatch, type SendResult } from "./queue.js";
import { fetchTransport, type Transport, type TransportResponse } from "./transport.js";
import { createWarnOncePerKey, warn, type WarnOncePerKey } from "./warn.js";

export interface ClientConfig {
  /** The collector's base URL, e.g. https://collector.example.com. Batches go to `{endpoint}/v1/batch`. */
  endpoint: string;
  /** Sent as the `X-Write-Key` header. */
  writeKey: string;
  /** How batches are sent. Defaults to `fetch`; tests pass `memoryTransport()` instead. */
  transport?: Transport;
  /** Log every event the collector rejects, with the reason. Off by default. */
  debug?: boolean;
  /** The app's version, sent as context.app_version. 1 to 64 characters. */
  appVersion?: string;
  /**
   * Send automatic events, like page views. On by default for `init()`, off for
   * `createClient()`. Only runs in a browser.
   */
  autocapture?: boolean | undefined;
}

export interface TrackOptions {
  /** What the event acted on, e.g. `{ type: "delegate", id: delegate.id }`. */
  target?: Target;
}

export interface Client {
  /**
   * Say who's signed in. Pass the app's own user ID, never an email. Every later event carries
   * it, with the traits in context, until `reset()`.
   */
  identify(userId: string, traits?: Traits): void;
  /**
   * Record an event. It's queued and sent with the next batch: as soon as 20 are waiting, or 5
   * seconds after the first of them. Never throws: analytics must not break the app.
   */
  track(name: string, properties?: Properties, options?: TrackOptions): void;
  /**
   * Send every queued event now. Resolves once they, and any batch already being sent, are sent
   * or dropped. Never rejects, and sends nothing when nothing is queued.
   */
  flush(): Promise<void>;
  /**
   * On sign-out: send what's queued, then forget the user and their traits, and start a new
   * session. Events tracked before keep the user they had.
   */
  reset(): void;
  /** Stop automatic events. `init()` calls it on the client it replaces. Tracked events still send. */
  stopAutocapture(): void;
}

/**
 * The null object: a client that does nothing, used when the config can't work. Apps can call it
 * like any other client, so they never need `if (analytics)` checks.
 */
export const noopClient: Client = Object.freeze({
  identify: () => undefined,
  track: () => undefined,
  flush: () => Promise.resolve(),
  reset: () => undefined,
  stopAutocapture: () => undefined,
});

/**
 * Make a client. With a config that can't work (no endpoint or write key, say), it warns once
 * and returns `noopClient`, so the app runs normally without a collector.
 */
export function createClient(config: ClientConfig): Client {
  return createClientWith(config, AUTOCAPTURE_PLUGINS);
}

/** createClient(), with the plugins `autocapture: true` starts. Tests pass their own. */
export function createClientWith(config: ClientConfig, plugins: readonly Plugin[]): Client {
  const checked = checkConfig(config);
  if (!checked) return noopClient;

  const url = checked.batchUrl;
  const transport = checked.transport ?? fetchTransport();
  // Each kind of problem warns once per client, so a collector that's down doesn't flood the
  // console.
  const warnOnce = createWarnOncePerKey();
  const identity: Omit<EventState, "sessionId"> = {
    userId: null,
    traits: undefined,
    appVersion: checked.appVersion,
  };
  const sessions = createSessions();

  /** Send one batch and say what the queue should do next. Never rejects. */
  const sendBatch: SendBatch = async (batch, options) => {
    try {
      const request = { url, writeKey: checked.writeKey, batch };
      const response = await transport.send(
        options?.keepalive ? { ...request, keepalive: true } : request,
      );
      if (response.status === 200 && checked.debug) logRejections(batch, response.body);
      return nextStep(response, batch, warnOnce);
    } catch (error) {
      warnOnce(
        "send-error",
        `sending failed (${errorMessage(error)}), so the batch will be sent again.`,
      );
      return { action: "retry" };
    }
  };
  // A copy of the queue is saved, so the next page load can send what this one couldn't.
  const store = createQueueStore(url, checked.writeKey, warnOnce);
  const queue = createQueue(sendBatch, {
    onChange: () => {
      store.save(() => queue.snapshot());
    },
  });
  const left = store.takeOver();
  if (left.events.length > 0 || left.dropped > 0) queue.restore(left);
  // When the page is hidden or closing: save everything now, then send what fits with keepalive.
  onPageHidden(() => {
    store.saveNow(queue.snapshot());
    queue.sendBeforeClose();
  });

  const client: Client = {
    identify(userId, traits) {
      if (!isStringOfLength(userId, 1, 128)) {
        warn("identify() needs a user ID of 1 to 128 characters, so it was ignored.");
        return;
      }
      if (containsEmail(userId)) {
        warn("identify() was passed an email; pass the app's own user ID instead. It was ignored.");
        return;
      }
      const sameUser = userId === identity.userId;
      identity.userId = userId;
      // Apps calling from JavaScript may pass null; it means no traits, like undefined.
      const given = (traits as Traits | null | undefined) ?? undefined;
      // Traits replace the old ones; identifying the same user again without traits keeps them.
      identity.traits = given === undefined && sameUser ? identity.traits : checkedTraits(given);
    },

    reset() {
      // Sent with the user they were tracked with; reset() doesn't wait for it.
      void queue.flush();
      identity.userId = null;
      identity.traits = undefined;
      sessions.reset();
    },

    track(name, properties = {}, options = {}) {
      try {
        // Built now, so the event keeps the user, session and timestamp of this call.
        const event = prepareEvent(
          { name, properties, target: (options as TrackOptions | null)?.target },
          { eventState: () => ({ ...identity, sessionId: sessions.current() }), warnOnce },
        );
        if (event) queue.add(event);
      } catch (error) {
        warnOnce(
          "track-error",
          `track() failed (${errorMessage(error)}), so the event was dropped.`,
        );
      }
    },

    flush: () => queue.flush(),

    stopAutocapture: () => {
      stopPlugins();
    },
  };

  const stopPlugins = checked.autocapture
    ? startPlugins(plugins, {
        track: (name, properties, options) => {
          client.track(name, properties, options);
        },
        warn: (message) => {
          warnOnce(`plugin:${message}`, message);
        },
      })
    : () => undefined;
  return client;
}

/**
 * What to do after the collector answered, following the status table in schema/README.md. Each
 * status warns once per client, so a collector that's down doesn't flood the console.
 */
export function nextStep(
  response: TransportResponse,
  batch: Batch,
  warnOnce: WarnOncePerKey,
): SendResult {
  const { status } = response;
  const count = batch.events.length;
  const events = count === 1 ? "1 event" : `${String(count)} events`;
  const answered = `the collector answered ${String(status)}`;
  if (status === 200) return { action: "done", delivered: true };
  if (status === 401) {
    warnOnce(
      "status:401",
      `${answered} (bad write key), so sending stopped until the next page load. Events are kept.`,
    );
    return { action: "stop" };
  }
  if (status === 413 && count > 1) return { action: "split" };
  if (status === 413) {
    warnOnce("status:413", `${answered} to a single event, so it was dropped.`);
    return { action: "done", delivered: false };
  }
  if (status === 429 || status >= 500) {
    warnOnce(`status:${String(status)}`, `${answered}, so the batch will be sent again.`);
    // Only a 429 waits as long as Retry-After says; 5xx always backs off, and gives up.
    return status === 429 && response.retryAfter !== undefined
      ? { action: "retry", waitMs: response.retryAfter * 1000 }
      : { action: "retry" };
  }
  // 400, and any status the contract doesn't list: resending can't fix it.
  warnOnce(`status:${String(status)}`, `${answered}, so a batch of ${events} was dropped.`);
  return { action: "done", delivered: false };
}

/**
 * Run `listener` on pagehide, and whenever the page becomes hidden: the last moments a page can
 * be relied on, since mobile browsers often discard hidden pages without firing pagehide.
 */
function onPageHidden(listener: () => void): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("pagehide", listener);
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") listener();
  });
}

function logRejections(batch: Batch, body: unknown): void {
  const names = new Map(batch.events.map((event) => [event.event_id, event.name]));
  for (const { event_id, reason, detail } of rejectionsIn(body)) {
    const name = (event_id !== null && names.get(event_id)) || "an event";
    warn(`the collector rejected ${name}: ${reason} (${detail})`);
  }
}

/** The rejections in a 200 response. The body comes off the network, so check its shape. */
function rejectionsIn(body: unknown): Rejection[] {
  if (typeof body !== "object" || body === null || !("rejected" in body)) return [];
  return Array.isArray(body.rejected) ? body.rejected.filter(isRejection) : [];
}

function isRejection(value: unknown): value is Rejection {
  if (typeof value !== "object" || value === null) return false;
  const { event_id, reason, detail } = value as Partial<Record<keyof Rejection, unknown>>;
  return (
    (typeof event_id === "string" || event_id === null) &&
    typeof reason === "string" &&
    typeof detail === "string"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Only the allowed traits, and only valid values: role, 1 to 64 characters. */
function checkedTraits(traits: Traits | undefined): Traits | undefined {
  if (traits === undefined) return undefined;
  if (typeof traits !== "object") {
    warn("identify() traits must be an object like { role }, so they were left out.");
    return undefined;
  }
  const { role } = traits as { role?: unknown };
  if (role === undefined) return undefined;
  if (isStringOfLength(role, 1, 64)) return { role };
  warn("identify() traits.role must be 1 to 64 characters, so it was left out.");
  return undefined;
}
