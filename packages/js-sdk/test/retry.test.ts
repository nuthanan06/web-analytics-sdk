import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEvent } from "../src/event.js";
import type { AnalyticsEvent, Batch } from "../src/index.js";
import { createQueue, MAX_QUEUED_EVENTS, type SendResult } from "../src/queue.js";
import { freshState } from "./sizes.js";

const start = new Date("2026-12-23T12:00:00.000Z").getTime();

beforeEach(() => {
  vi.useFakeTimers({ now: start });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const done: SendResult = { action: "done", delivered: true };

function event(n: number): AnalyticsEvent {
  return buildEvent("note_saved", { n }, undefined, freshState);
}

/** A sender that answers with each result in turn, then `done`, recording when each batch went. */
function scripted(...results: SendResult[]) {
  const batches: (Batch & { at: number })[] = [];
  const send = vi.fn((batch: Batch) => {
    batches.push({ ...batch, at: Date.now() - start });
    return Promise.resolve(results.shift() ?? done);
  });
  return {
    batches,
    send,
    /** Seconds after the start that each batch was sent. */
    times: () => batches.map((batch) => batch.at / 1000),
    sizes: () => batches.map((batch) => batch.events.length),
    numbers: () => batches.map((batch) => batch.events.map((e) => e.properties.n)),
  };
}

const silencedWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
const noJitter = { random: () => 0 };

describe("a batch that should be retried", () => {
  it("is sent again after 1, 2, 4, 8 and 16 seconds, then the queue stops and keeps it", async () => {
    const warning = silencedWarn();
    const sender = scripted(...Array<SendResult>(6).fill({ action: "retry" }));
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sender.times()).toEqual([0, 1, 3, 7, 15, 31]);
    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual([
      "[web-analytics-sdk] the collector failed 6 times in a row, so sending stopped until the next page load. 1 events are kept.",
    ]);

    // Stopped: later events are kept but nothing more is sent.
    queue.add(event(2));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sender.send).toHaveBeenCalledTimes(6);
  });

  it("waits up to a second more, as jitter", async () => {
    const sender = scripted({ action: "retry" });
    const queue = createQueue(sender.send, { random: () => 0.5 });

    queue.add(event(1));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(1499);
    expect(sender.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it("waits exactly as long as asked, as with Retry-After", async () => {
    const sender = scripted({ action: "retry", waitMs: 30_000 });
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(sender.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(sender.times()).toEqual([0, 30]);
  });

  it("is sent again with the same events, before any added since", async () => {
    const sender = scripted({ action: "retry" });
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    queue.add(event(2));
    await queue.flush();
    queue.add(event(3));
    await vi.advanceTimersByTimeAsync(1000);
    await queue.flush();

    expect(sender.numbers()).toEqual([[1, 2], [1, 2], [3]]);
    expect(sender.batches[1]?.events[0]?.event_id).toBe(sender.batches[0]?.events[0]?.event_id);
  });

  it("starts the backoff over after a success", async () => {
    const sender = scripted({ action: "retry" }, { action: "retry" }, done, { action: "retry" });
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(3000);
    queue.add(event(2));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(1000);

    expect(sender.times()).toEqual([0, 1, 3, 3, 4]);
  });

  it("is retried when send() rejects or throws", async () => {
    let calls = 0;
    const queue = createQueue(() => {
      calls++;
      if (calls === 1) throw new Error("broken");
      if (calls === 2) return Promise.reject(new Error("offline"));
      return Promise.resolve(done);
    }, noJitter);

    queue.add(event(1));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(3000);

    expect(calls).toBe(3);
  });
});

describe("a batch that's too big", () => {
  it("is split in half, and each half sent on its own", async () => {
    const sender = scripted({ action: "split" });
    const queue = createQueue(sender.send);

    for (let i = 0; i < 20; i++) queue.add(event(i));
    queue.add(event(20));
    await queue.flush();

    expect(sender.sizes()).toEqual([20, 10, 10, 1]);
  });

  it("is split again when a half is still too big", async () => {
    const sender = scripted({ action: "split" }, { action: "split" });
    const queue = createQueue(sender.send);

    for (let i = 0; i < 20; i++) queue.add(event(i));
    await queue.flush();

    expect(sender.sizes()).toEqual([20, 10, 5, 5, 10]);
    // The last three batches delivered every event once, in order.
    expect(sender.numbers().slice(2).flat()).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("is dropped when it's a single event", async () => {
    const sender = scripted({ action: "split" });
    const queue = createQueue(sender.send);

    queue.add(event(1));
    queue.add(event(2));
    await queue.flush();
    // The queue split the pair; now the first half alone is "too big" too.
    expect(sender.sizes()).toEqual([2, 1, 1]);

    const single = scripted({ action: "split" });
    const other = createQueue(single.send);
    other.add(event(3));
    await other.flush();
    other.add(event(4));
    await other.flush();
    expect(single.numbers()).toEqual([[3], [4]]);
  });
});

describe("stop", () => {
  it("keeps every event and sends nothing more", async () => {
    const sender = scripted({ action: "stop" });
    const queue = createQueue(sender.send);

    for (let i = 0; i < 25; i++) queue.add(event(i));
    await queue.flush();
    for (let i = 0; i < 25; i++) queue.add(event(i));
    await queue.flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sender.sizes()).toEqual([20]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("flush()", () => {
  it("resolves once every waiting event has been tried, without waiting for retries", async () => {
    const sender = scripted({ action: "retry" });
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    let flushed = false;
    void queue.flush().then(() => (flushed = true));
    await vi.advanceTimersByTimeAsync(0);

    expect(flushed).toBe(true);
    expect(sender.send).toHaveBeenCalledOnce();
  });

  it("resolves at once, with no request, while waiting to retry", async () => {
    const sender = scripted({ action: "retry" });
    const queue = createQueue(sender.send, noJitter);

    queue.add(event(1));
    await queue.flush();
    queue.add(event(2));
    await queue.flush();

    expect(sender.send).toHaveBeenCalledOnce();
  });

  it("waits through splits until every event has been tried", async () => {
    const sender = scripted({ action: "split" });
    const queue = createQueue(sender.send);

    for (let i = 0; i < 10; i++) queue.add(event(i));
    await queue.flush();

    expect(sender.sizes()).toEqual([10, 5, 5]);
  });

  it("resolves at once after the queue stopped", async () => {
    const sender = scripted({ action: "stop" });
    const queue = createQueue(sender.send);

    queue.add(event(1));
    await queue.flush();
    queue.add(event(2));
    await expect(queue.flush()).resolves.toBeUndefined();
    expect(sender.send).toHaveBeenCalledOnce();
  });
});

describe("a full queue", () => {
  /** A queue stuck retrying its first batch for a minute, so events pile up behind it. */
  async function stuckQueue(...later: SendResult[]) {
    const sender = scripted({ action: "retry", waitMs: 60_000 }, ...later);
    const queue = createQueue(sender.send);
    queue.add(event(0));
    await queue.flush();
    return { sender, queue };
  }

  it(`keeps ${String(MAX_QUEUED_EVENTS)} events, dropping the oldest, and warns once`, async () => {
    const warning = silencedWarn();
    const { sender, queue } = await stuckQueue();

    for (let i = 1; i <= MAX_QUEUED_EVENTS + 9; i++) queue.add(event(i));
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.flush();

    const sent = sender.batches.slice(1).flatMap((batch) => batch.events);
    expect(sent).toHaveLength(MAX_QUEUED_EVENTS);
    // Events 0 to 9 were the oldest.
    expect(sent[0]?.properties.n).toBe(10);
    expect(warning).toHaveBeenCalledOnce();
    expect(String(warning.mock.calls[0]?.[0])).toContain("the oldest are being dropped");
  });

  it("reports the count in events_dropped until a batch is delivered", async () => {
    silencedWarn();
    const { sender, queue } = await stuckQueue({ action: "done", delivered: false });

    for (let i = 1; i <= MAX_QUEUED_EVENTS + 9; i++) queue.add(event(i));
    await vi.advanceTimersByTimeAsync(60_000);
    await queue.flush();

    const counts = sender.batches.map((batch) => batch.events_dropped);
    // Before any drop; then dropped unread (a 400), so still reported; then delivered; then 0.
    expect(counts.slice(0, 4)).toEqual([0, 10, 10, 0]);
    expect(counts.slice(4).every((count) => count === 0)).toBe(true);
  });
});

describe("snapshot() and restore()", () => {
  it("snapshot() has every waiting event, the batch being sent included, and the dropped count", async () => {
    let finish: (result: SendResult) => void = () => undefined;
    const queue = createQueue(() => new Promise((resolve) => (finish = resolve)));
    for (let i = 0; i < 21; i++) queue.add(event(i));
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.snapshot()).toMatchObject({ dropped: 0 });
    expect(queue.snapshot().events).toHaveLength(21);
    finish(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().events.map((e) => e.properties.n)).toEqual([20]);
  });

  it("restore() sends at once, adds the dropped count, and keeps to the limit", async () => {
    silencedWarn();
    const sender = scripted();
    const queue = createQueue(sender.send);

    queue.restore({
      events: Array.from({ length: MAX_QUEUED_EVENTS + 5 }, (_, i) => event(i)),
      dropped: 2,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(sender.batches[0]?.events_dropped).toBe(7);
    expect(sender.batches[0]?.events[0]?.properties.n).toBe(5);
  });

  it("calls onChange when events come and go", async () => {
    const onChange = vi.fn();
    const queue = createQueue(scripted().send, { onChange });

    queue.add(event(1));
    expect(onChange).toHaveBeenCalledTimes(1);
    await queue.flush();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(queue.snapshot().events).toHaveLength(0);
  });
});
