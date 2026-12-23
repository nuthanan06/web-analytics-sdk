import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonBytes } from "../src/bytes.js";
import { buildEvent } from "../src/event.js";
import type { AnalyticsEvent, Batch } from "../src/index.js";
import {
  createQueue,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  takeBatch,
  type SendBatch,
} from "../src/queue.js";
import { freshState, propertiesOfSize } from "./sizes.js";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00.000Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

function event(n: number): AnalyticsEvent {
  return buildEvent("note_saved", { n }, undefined, freshState);
}

/** A sender that records each batch and finishes at once. */
function recorder() {
  const batches: Batch[] = [];
  const send = vi.fn<SendBatch>((batch) => {
    batches.push(batch);
    return Promise.resolve();
  });
  return { batches, send, sizes: () => batches.map((batch) => batch.events.length) };
}

/** A sender whose sends finish only when the test says so. */
function slowSender() {
  const batches: Batch[] = [];
  const finishers: (() => void)[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const send: SendBatch = (batch) => {
    batches.push(batch);
    inFlight++;
    mostInFlight = Math.max(mostInFlight, inFlight);
    return new Promise((resolve) =>
      finishers.push(() => {
        inFlight--;
        resolve();
      }),
    );
  };
  return {
    batches,
    send,
    mostInFlight: () => mostInFlight,
    /** Finish the oldest send still going, and let the queue move on. */
    finishNext: async () => {
      await vi.advanceTimersByTimeAsync(0);
      finishers.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

describe("createQueue", () => {
  it("sends 50 events as 20, 20 and then 10 after 5 seconds", async () => {
    const { send, sizes } = recorder();
    const queue = createQueue(send);

    for (let i = 0; i < 50; i++) queue.add(event(i));
    await vi.advanceTimersByTimeAsync(0);
    expect(sizes()).toEqual([20, 20]);

    await vi.advanceTimersByTimeAsync(5000);
    expect(sizes()).toEqual([20, 20, 10]);
  });

  it("keeps the order events were added in", async () => {
    const { batches, send } = recorder();
    const queue = createQueue(send);
    const events = Array.from({ length: 25 }, (_, i) => event(i));

    for (const e of events) queue.add(e);
    await queue.flush();

    expect(batches.flatMap((batch) => batch.events)).toEqual(events);
  });

  it("sends nothing before 5 seconds", async () => {
    const { send, sizes } = recorder();
    const queue = createQueue(send);

    queue.add(event(1));
    queue.add(event(2));
    await vi.advanceTimersByTimeAsync(4999);
    expect(send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(sizes()).toEqual([2]);
  });

  it("counts the 5 seconds from the first event, not the latest", async () => {
    const { send, sizes } = recorder();
    const queue = createQueue(send);

    queue.add(event(1));
    await vi.advanceTimersByTimeAsync(4000);
    queue.add(event(2));
    await vi.advanceTimersByTimeAsync(1000);

    expect(sizes()).toEqual([2]);
  });

  it("runs no timer while it's empty", async () => {
    const queue = createQueue(recorder().send);
    expect(vi.getTimerCount()).toBe(0);

    queue.add(event(1));
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(vi.getTimerCount()).toBe(0);

    // A full batch is sent at once, and its timer is cleared.
    for (let i = 0; i < 20; i++) queue.add(event(i));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sets sent_at when the batch is sent, not when events were added", async () => {
    const { batches, send } = recorder();
    const queue = createQueue(send);

    queue.add(event(1));
    await vi.advanceTimersByTimeAsync(5000);

    expect(batches[0]?.events[0]?.timestamp).toBe("2026-12-22T12:00:00.000Z");
    expect(batches[0]?.sent_at).toBe("2026-12-22T12:00:05.000Z");
    expect(batches[0]?.events_dropped).toBe(0);
  });

  it("sends one batch at a time, in order", async () => {
    const sender = slowSender();
    const queue = createQueue(sender.send);

    for (let i = 0; i < 40; i++) queue.add(event(i));
    queue.add(event(40));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sender.batches).toHaveLength(1);

    await sender.finishNext();
    expect(sender.batches).toHaveLength(2);
    await sender.finishNext();
    expect(sender.batches.map((batch) => batch.events.length)).toEqual([20, 20, 1]);
    await sender.finishNext();

    expect(sender.mostInFlight()).toBe(1);
    expect(sender.batches.map((batch) => batch.events[0].properties.n)).toEqual([0, 20, 40]);
  });

  it("splits a batch that would go over 500 KB", async () => {
    const { batches, send } = recorder();
    const queue = createQueue(send);
    const big = propertiesOfSize(32 * 1024, "x");

    // 20 events of 32 KB are 640 KB: too big for one request.
    for (let i = 0; i < 20; i++) queue.add(buildEvent("note_saved", big, undefined, freshState));
    await queue.flush();

    expect(batches.map((batch) => batch.events.length)).toEqual([15, 5]);
    for (const batch of batches) expect(jsonBytes(batch)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    // Packed as full as it can be: one more event wouldn't have fit.
    const [first, second] = batches as [Batch, Batch];
    const withOneMore = { ...first, events: [...first.events, ...second.events.slice(0, 1)] };
    expect(jsonBytes(withOneMore)).toBeGreaterThan(MAX_BATCH_BYTES);
  });

  it("drops nothing when a send fails, and still sends the next batch", async () => {
    const batches: Batch[] = [];
    const send = vi.fn<SendBatch>((batch) => {
      batches.push(batch);
      return batches.length === 1 ? Promise.reject(new Error("offline")) : Promise.resolve();
    });
    const queue = createQueue(send);

    for (let i = 0; i < 20; i++) queue.add(event(i));
    queue.add(event(20));
    await queue.flush();

    expect(batches.map((batch) => batch.events.length)).toEqual([20, 1]);
  });

  it("still sends the next batch when a send throws before returning a promise", async () => {
    let calls = 0;
    const queue = createQueue(() => {
      calls++;
      if (calls === 1) throw new Error("broken");
      return Promise.resolve();
    });

    queue.add(event(1));
    await queue.flush();
    queue.add(event(2));
    await queue.flush();

    expect(calls).toBe(2);
  });
});

describe("Queue.flush", () => {
  it("sends what's waiting now, without waiting 5 seconds", async () => {
    const { send, sizes } = recorder();
    const queue = createQueue(send);

    queue.add(event(1));
    queue.add(event(2));
    await queue.flush();

    expect(sizes()).toEqual([2]);
    // Its timer was cleared, so nothing more is sent later.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sizes()).toEqual([2]);
  });

  it("makes no request when nothing is waiting", async () => {
    const { send } = recorder();
    await createQueue(send).flush();
    expect(send).not.toHaveBeenCalled();
  });

  it("resolves only once the batch already being sent and its own events are done", async () => {
    const sender = slowSender();
    const queue = createQueue(sender.send);
    for (let i = 0; i < 20; i++) queue.add(event(i));
    queue.add(event(20));

    let flushed = false;
    void queue.flush().then(() => (flushed = true));

    await vi.advanceTimersByTimeAsync(0);
    await sender.finishNext();
    expect(sender.batches).toHaveLength(2);
    expect(flushed).toBe(false);

    await sender.finishNext();
    expect(flushed).toBe(true);
  });

  it("waits for a batch already being sent even when nothing else is waiting", async () => {
    const sender = slowSender();
    const queue = createQueue(sender.send);
    for (let i = 0; i < 20; i++) queue.add(event(i));

    let flushed = false;
    void queue.flush().then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toBe(false);

    await sender.finishNext();
    expect(flushed).toBe(true);
    expect(sender.batches).toHaveLength(1);
  });

  it("doesn't wait for events added after it was called", async () => {
    const sender = slowSender();
    const queue = createQueue(sender.send);
    queue.add(event(1));

    let flushed = false;
    void queue.flush().then(() => (flushed = true));
    queue.add(event(2));
    await sender.finishNext();

    expect(flushed).toBe(true);
    expect(sender.batches.map((batch) => batch.events.length)).toEqual([1]);
  });

  it("never rejects, even when the send does", async () => {
    const queue = createQueue(() => Promise.reject(new Error("offline")));
    queue.add(event(1));
    await expect(queue.flush()).resolves.toBeUndefined();
  });
});

describe("takeBatch", () => {
  it("takes at most 100 events", () => {
    const events = Array.from({ length: 150 }, (_, i) => event(i));
    expect(takeBatch(events, new Date().toISOString()).events).toHaveLength(MAX_BATCH_EVENTS);
  });

  it("takes all of them when they fit", () => {
    const events = [event(1), event(2)];
    expect(takeBatch(events, new Date().toISOString()).events).toEqual(events);
  });

  it("counts the body in UTF-8 bytes", () => {
    // These are 32 KB in UTF-8 but nearly half that in characters, since é takes two bytes.
    // Counted in characters, all 20 would seem to fit.
    const big = buildEvent("note_saved", propertiesOfSize(32 * 1024, "é"), undefined, freshState);
    const batch = takeBatch(Array(20).fill(big) as AnalyticsEvent[], new Date().toISOString());

    expect(batch.events).toHaveLength(15);
    expect(jsonBytes(batch)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  });

  it("still takes one event that's too big on its own, so the queue can't get stuck", () => {
    const huge = buildEvent("note_saved", { note: "x".repeat(600_000) }, undefined, freshState);
    expect(takeBatch([huge, event(1)], new Date().toISOString()).events).toEqual([huge]);
  });
});
