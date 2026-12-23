// Holds events and sends them in batches: 20 at a time, or whatever is waiting 5 seconds after the
// first one arrived. Batches go out one at a time, in order, each within the collector's limits.

import { jsonBytes } from "./bytes.js";
import type { Batch } from "./generated/collector.js";
import type { AnalyticsEvent } from "./generated/event.js";

/** As soon as this many events are waiting, they're sent. */
export const BATCH_SIZE = 20;
/** Fewer events are sent this long after the first of them was added. */
export const BATCH_DELAY_MS = 5000;
/** The collector's limits for one request (schema/README.md). */
export const MAX_BATCH_EVENTS = 100;
export const MAX_BATCH_BYTES = 500 * 1024;

export interface Queue {
  /** Queue an event. It's sent with the next batch. */
  add(event: AnalyticsEvent): void;
  /**
   * Send everything waiting now. Resolves once those events, and any batch already being sent,
   * are sent or dropped. Never rejects. With nothing waiting, it sends nothing.
   */
  flush(): Promise<void>;
}

/**
 * Sends one batch. Resolves when it's done, however it went: the queue doesn't retry. If it
 * rejects anyway, the batch counts as dropped and the next one still goes.
 */
export type SendBatch = (batch: Batch) => Promise<void>;

export function createQueue(send: SendBatch): Queue {
  let waiting: AnalyticsEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Every batch is chained onto the one before, so only one is sent at a time, in order. The
  // chain never rejects, so one failed batch can't stop the rest.
  let sending: Promise<void> = Promise.resolve();

  /** Take everything waiting and send it after the batches already on their way. */
  function cut(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.length === 0) return sending;
    const events = waiting;
    waiting = [];
    sending = sending.then(() => sendAll(events, send));
    return sending;
  }

  return {
    add(event) {
      waiting.push(event);
      if (waiting.length >= BATCH_SIZE) void cut();
      else timer ??= setTimeout(() => void cut(), BATCH_DELAY_MS);
    },
    flush: cut,
  };
}

/** Send events in as few requests as the limits allow, one after another. */
async function sendAll(events: readonly AnalyticsEvent[], send: SendBatch): Promise<void> {
  let rest = events;
  while (rest.length > 0) {
    // Made just before it's sent, so sent_at is the time this request leaves.
    const batch = takeBatch(rest, new Date().toISOString());
    rest = rest.slice(batch.events.length);
    try {
      await send(batch);
    } catch {
      // Dropped. Warning about it is the sender's job.
    }
  }
}

/**
 * A batch of the first events that fit in one request: at most 100 events and 500 KB of body.
 * Always at least one event, so the queue can't get stuck; prepareEvent() keeps each event to
 * 32 KB, so one alone always fits.
 */
export function takeBatch(events: readonly AnalyticsEvent[], sentAt: string): Batch {
  const envelope = { sent_at: sentAt, events_dropped: 0 };
  const taken: AnalyticsEvent[] = [];
  // The body is the envelope with each event's JSON inside "[]", separated by commas.
  let bytes = jsonBytes({ ...envelope, events: [] });
  for (const event of events) {
    const added = jsonBytes(event) + (taken.length > 0 ? 1 : 0);
    const full = taken.length >= MAX_BATCH_EVENTS || bytes + added > MAX_BATCH_BYTES;
    if (full && taken.length > 0) break;
    taken.push(event);
    bytes += added;
  }
  // Never empty: sendAll() only asks for a batch while events are left.
  return { ...envelope, events: taken as Batch["events"] };
}
