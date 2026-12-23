// Holds events until the collector has handled them, and sends them in batches from the front, one
// at a time: 20 as soon as they're waiting, or whatever is waiting 5 seconds after the first one
// arrived. What happens after each send (remove, retry, split or stop) is up to send().

import { jsonBytes } from "./bytes.js";
import type { Batch } from "./generated/collector.js";
import type { AnalyticsEvent } from "./generated/event.js";
import { warn } from "./warn.js";

/** As soon as this many events are waiting, they're sent. Also the most sent in one request. */
export const BATCH_SIZE = 20;
/** Fewer events are sent this long after the first of them was added. */
export const BATCH_DELAY_MS = 5000;
/** The collector's limits for one request (schema/README.md). */
export const MAX_BATCH_EVENTS = 100;
export const MAX_BATCH_BYTES = 500 * 1024;
/** The most sent when the page closes: browsers cap keepalive bodies at 64 KB. */
export const MAX_KEEPALIVE_BYTES = 60 * 1024;
/** The most events kept. Past this, the oldest waiting event is dropped and counted. */
export const MAX_QUEUED_EVENTS = 1000;
/** Waits before each retry after a failure, in seconds, plus up to a second of jitter. */
export const BACKOFF_SECONDS = [1, 2, 4, 8, 16] as const;

/** What the queue does with a batch once send() has tried it. */
export type SendResult =
  /** The collector is done with it: remove it. `delivered` is false when it was dropped unread. */
  | { action: "done"; delivered: boolean }
  /** Send it again, after `waitMs` if given (Retry-After), otherwise with backoff. */
  | { action: "retry"; waitMs?: number }
  /** Too big: send each half on its own. */
  | { action: "split" }
  /** Keep every event, and send nothing more until the next page load. */
  | { action: "stop" };

/**
 * Sends one batch and says what to do next. If it rejects anyway, the batch is retried. With
 * `keepalive`, the page is closing: the request must outlive it.
 */
export type SendBatch = (batch: Batch, options?: { keepalive?: boolean }) => Promise<SendResult>;

export interface Queue {
  /** Queue an event. It's sent with the next batch. */
  add(event: AnalyticsEvent): void;
  /**
   * Send everything waiting now. Resolves once every event waiting has been tried once, or the
   * queue is waiting to retry or has stopped: it never waits for a retry. Never rejects, and
   * makes no request when nothing is waiting.
   */
  flush(): Promise<void>;
  /** Every event still waiting, the batch being sent included, and the dropped count. */
  snapshot(): QueueSnapshot;
  /** Take over events an earlier page load left unsent. They're sent as soon as possible. */
  restore(saved: QueueSnapshot): void;
  /**
   * The page is closing: send what fits in one keepalive request (under 60 KB), oldest first,
   * whatever else is going on. Its events are removed only after a 200; until then they stay
   * queued, and saved.
   */
  sendBeforeClose(): void;
}

/** What a queue holds: enough to carry on where it left off. */
export interface QueueSnapshot {
  events: AnalyticsEvent[];
  /** Events dropped because the queue was full, not yet reported in a delivered batch. */
  dropped: number;
}

export interface QueueOptions {
  /** For tests: a number from 0 up to 1 that sets the jitter. */
  random?: () => number;
  /** Called whenever the events or the dropped count change, e.g. to save them. */
  onChange?: () => void;
}

interface Entry {
  event: AnalyticsEvent;
  /** The order it was added in, so flush() can tell which events it waits for. */
  seq: number;
}

export function createQueue(
  send: SendBatch,
  { random = Math.random, onChange = () => undefined }: QueueOptions = {},
): Queue {
  // The one list: events stay here, oldest first, until the collector has handled them.
  const entries: Entry[] = [];
  let nextSeq = 0;
  /** Events up to this seq are due: sent as soon as the queue is free. */
  let dueThrough = -1;
  /** Every event up to this seq has been tried at least once. */
  let triedThrough = -1;
  /** The events being sent right now by the queue: never dropped for space. */
  let inFlight = new Set<Entry>();
  /** Sizes for the next batches after a 413, front first. */
  const splits: number[] = [];
  /** Failures in a row, for the backoff. */
  let failures = 0;
  /** Events dropped because the queue was full, not yet reported in a delivered batch. */
  let dropped = 0;
  let warnedFull = false;
  let stopped = false;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const waiters: { through: number; resolve: () => void }[] = [];

  function markDue(): void {
    clearTimeout(batchTimer);
    batchTimer = undefined;
    const last = entries.at(-1);
    if (last) dueThrough = Math.max(dueThrough, last.seq);
    void pump();
  }

  /** Resolve each flush() whose events have all been tried, or that would wait for a retry. */
  function settle(): void {
    const waitingToRetry = stopped || retryTimer !== undefined;
    const oldest = entries[0]?.seq ?? Infinity;
    for (const waiter of [...waiters]) {
      if (waitingToRetry || waiter.through <= triedThrough || oldest > waiter.through) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  }

  function stop(): void {
    stopped = true;
    clearTimeout(batchTimer);
    clearTimeout(retryTimer);
    batchTimer = retryTimer = undefined;
  }

  function scheduleRetry(waitMs: number | undefined): void {
    if (waitMs === undefined) {
      failures++;
      const seconds = BACKOFF_SECONDS[failures - 1];
      if (seconds === undefined) {
        stop();
        warn(
          `the collector failed ${String(failures)} times in a row, so sending stopped until the next page load. ${String(entries.length)} events are kept.`,
        );
        return;
      }
      waitMs = seconds * 1000 + random() * 1000;
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void pump();
    }, waitMs);
  }

  /** Send the batch at the front if one is due and nothing is in the way, then the next. */
  async function pump(): Promise<void> {
    const due = entries.filter((entry) => entry.seq <= dueThrough);
    if (inFlight.size > 0 || stopped || retryTimer !== undefined || due.length === 0) {
      settle();
      return;
    }

    const batch = takeBatch(
      due.slice(0, splits[0] ?? BATCH_SIZE).map((entry) => entry.event),
      new Date().toISOString(),
      dropped,
    );
    const sent = due.slice(0, batch.events.length);
    const lastSeq = sent.at(-1)?.seq ?? -1;
    inFlight = new Set(sent);
    let result: SendResult;
    try {
      result = await send(batch);
    } catch {
      result = { action: "retry" };
    }
    inFlight = new Set();

    if (result.action === "split" && sent.length === 1) {
      // Can't be split further. The sender normally drops it itself, with a warning.
      result = { action: "done", delivered: false };
    }
    switch (result.action) {
      case "done":
        // By identity: a request sent as the page was hidden may already have removed some.
        remove(sent);
        splits.shift();
        failures = 0;
        triedThrough = Math.max(triedThrough, lastSeq);
        if (result.delivered) dropped = Math.max(0, dropped - (batch.events_dropped ?? 0));
        onChange();
        break;
      case "split":
        splits.shift();
        splits.unshift(Math.ceil(sent.length / 2), Math.floor(sent.length / 2));
        break;
      case "retry":
        triedThrough = Math.max(triedThrough, lastSeq);
        scheduleRetry(result.waitMs);
        break;
      case "stop":
        triedThrough = Math.max(triedThrough, lastSeq);
        stop();
        break;
    }
    await pump();
  }

  function remove(gone: readonly Entry[]): void {
    const set = new Set(gone);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (set.has(entries[i] as Entry)) entries.splice(i, 1);
    }
  }

  /** Add an event at the back, dropping the oldest waiting one if the queue is full. */
  function push(event: AnalyticsEvent): void {
    entries.push({ event, seq: nextSeq++ });
    if (entries.length <= MAX_QUEUED_EVENTS) return;
    // The oldest event that isn't being sent right now.
    entries.splice(
      entries.findIndex((entry) => !inFlight.has(entry)),
      1,
    );
    dropped++;
    if (!warnedFull) {
      warnedFull = true;
      warn(
        `more than ${String(MAX_QUEUED_EVENTS)} events are waiting, so the oldest are being dropped. The next batch the collector takes reports how many.`,
      );
    }
  }

  return {
    add(event) {
      push(event);
      onChange();
      if (stopped) return;
      const notDue = entries.filter((entry) => entry.seq > dueThrough).length;
      if (notDue >= BATCH_SIZE) markDue();
      else batchTimer ??= setTimeout(markDue, BATCH_DELAY_MS);
    },

    snapshot() {
      return { events: entries.map((entry) => entry.event), dropped };
    },

    restore(saved) {
      for (const event of saved.events) push(event);
      dropped += saved.dropped;
      onChange();
      if (!stopped) markDue();
    },

    sendBeforeClose() {
      // A stopped queue would only get the same answer again.
      if (stopped || entries.length === 0) return;
      const batch = takeBatch(
        entries.map((entry) => entry.event),
        new Date().toISOString(),
        dropped,
        MAX_KEEPALIVE_BYTES,
      );
      const sent = entries.slice(0, batch.events.length);
      void (async () => {
        let result: SendResult;
        try {
          result = await send(batch, { keepalive: true });
        } catch {
          return;
        }
        // Anything but a 200 leaves the events queued and saved, for the queue or the next page.
        if (result.action !== "done" || !result.delivered) return;
        remove(sent);
        dropped = Math.max(0, dropped - (batch.events_dropped ?? 0));
        onChange();
        settle();
      })();
    },

    flush() {
      const last = entries.at(-1);
      if (!last || stopped || retryTimer !== undefined) return Promise.resolve();
      const done = new Promise<void>((resolve) => waiters.push({ through: last.seq, resolve }));
      markDue();
      return done;
    },
  };
}

/**
 * A batch of the first events that fit in one request: at most 100 events and 500 KB of body (or
 * `maxBytes`). Always at least one event, so the queue can't get stuck; prepareEvent() keeps each
 * event to 32 KB, so one alone always fits, even in a keepalive request.
 */
export function takeBatch(
  events: readonly AnalyticsEvent[],
  sentAt: string,
  eventsDropped = 0,
  maxBytes = MAX_BATCH_BYTES,
): Batch {
  const envelope = { sent_at: sentAt, events_dropped: eventsDropped };
  const taken: AnalyticsEvent[] = [];
  // The body is the envelope with each event's JSON inside "[]", separated by commas.
  let bytes = jsonBytes({ ...envelope, events: [] });
  for (const event of events) {
    const added = jsonBytes(event) + (taken.length > 0 ? 1 : 0);
    const full = taken.length >= MAX_BATCH_EVENTS || bytes + added > maxBytes;
    if (full && taken.length > 0) break;
    taken.push(event);
    bytes += added;
  }
  // Never empty: the queue only asks for a batch while events are due.
  return { ...envelope, events: taken as Batch["events"] };
}
