import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonBytes } from "../src/bytes.js";
import { buildEvent } from "../src/event.js";
import { createClient, type AnalyticsEvent, type TransportResponse } from "../src/index.js";
import { createQueue, MAX_KEEPALIVE_BYTES, takeBatch, type SendResult } from "../src/queue.js";
import { memoryTransport } from "../src/testing.js";
import { fetchTransport, type TransportRequest } from "../src/transport.js";
import { fakeStorage } from "./fake-storage.js";
import { freshState, propertiesOfSize } from "./sizes.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

/** A browser page, as far as the SDK looks: a window with a size, a document that can hide. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  set(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

let page: EventTarget & { innerWidth: number; innerHeight: number };
let doc: FakeDocument;
let storage: Storage;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00.000Z") });
  page = Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 800 });
  doc = new FakeDocument();
  storage = fakeStorage();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const closePage = () => page.dispatchEvent(new Event("pagehide"));

function savedEvents(): AnalyticsEvent[] {
  const events: AnalyticsEvent[] = [];
  for (let i = 0; i < storage.length; i++) {
    const saved = JSON.parse(storage.getItem(storage.key(i) ?? "") ?? "null") as {
      events: AnalyticsEvent[];
    };
    events.push(...saved.events);
  }
  return events;
}

describe("when the page closes", () => {
  it("sends what's queued at once, with keepalive", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    client.track("csv_exported");
    closePage();
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.keepalive).toBe(true);
    expect(transport.requests[0]?.batch.events).toHaveLength(2);
  });

  it("saves the queue at once, without waiting for the next save", () => {
    const transport = memoryTransport(() => new Promise<TransportResponse>(() => undefined));
    const client = createClient({ ...config, transport });

    // The first track() saves; the next saves would wait a second.
    for (let i = 0; i < 5; i++) client.track("csv_exported");
    expect(savedEvents()).toHaveLength(1);
    closePage();

    expect(savedEvents()).toHaveLength(5);
  });

  it("keeps the body under 60 KB, oldest events first", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    // About 25 KB each: two fit under 60 KB, three don't.
    const big = propertiesOfSize(25 * 1024, "x");

    for (let i = 0; i < 5; i++) client.track("note_saved", { ...big, n: i });
    closePage();
    await vi.advanceTimersByTimeAsync(0);

    const [request] = transport.requests;
    expect(request?.keepalive).toBe(true);
    expect(jsonBytes(request?.batch)).toBeLessThanOrEqual(MAX_KEEPALIVE_BYTES);
    expect(request?.batch.events.map((event) => event.properties.n)).toEqual([0, 1]);
  });

  it("removes the events after a 200, so they aren't sent again", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    closePage();
    await vi.advanceTimersByTimeAsync(1000);
    await client.flush();

    expect(transport.requests).toHaveLength(1);
    expect(savedEvents()).toHaveLength(0);
  });

  it("keeps the events saved, and queued, when the keepalive request fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const statuses = [503];
    const transport = memoryTransport(() => ({ status: statuses.shift() ?? 200, body: null }));
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    closePage();
    await vi.advanceTimersByTimeAsync(0);
    expect(savedEvents()).toHaveLength(1);

    // The page lived on: the queue sends them as usual.
    await client.flush();
    expect(transport.requests.map((request) => request.keepalive ?? false)).toEqual([true, false]);
  });

  it("keeps the events saved when no answer comes, as when the page is gone", async () => {
    const transport = memoryTransport(() => new Promise<TransportResponse>(() => undefined));
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    closePage();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(savedEvents()).toHaveLength(1);
  });

  it("sends nothing when nothing is queued", async () => {
    const transport = memoryTransport();
    createClient({ ...config, transport });

    closePage();
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests).toHaveLength(0);
  });

  it("sends nothing after a 401 stopped the queue", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = memoryTransport(() => ({ status: 401, body: null }));
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    await client.flush();
    closePage();
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests).toHaveLength(1);
    expect(savedEvents()).toHaveLength(1);
  });
});

describe("when the page becomes hidden", () => {
  it("does the same as when it closes", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    doc.set("hidden");
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests.map((request) => request.keepalive)).toEqual([true]);
  });

  it("does nothing when it becomes visible again", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    doc.set("visible");
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests).toHaveLength(0);
  });
});

describe("Queue.sendBeforeClose", () => {
  const event = (n: number) => buildEvent("note_saved", { n }, undefined, freshState);

  it("includes the batch being sent, and a later answer to that batch removes nothing more", async () => {
    let finishRegular: (result: SendResult) => void = () => undefined;
    const sent: { keepalive: boolean; n: unknown[] }[] = [];
    const queue = createQueue((batch, options) => {
      sent.push({
        keepalive: options?.keepalive ?? false,
        n: batch.events.map((e) => e.properties.n),
      });
      if (options?.keepalive) return Promise.resolve({ action: "done", delivered: true });
      return new Promise((resolve) => (finishRegular = resolve));
    });

    for (let i = 0; i < 22; i++) queue.add(event(i));
    await vi.advanceTimersByTimeAsync(0);
    queue.sendBeforeClose();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.snapshot().events).toHaveLength(0);

    // Events tracked after the keepalive request must survive the regular batch's answer.
    for (let i = 22; i < 25; i++) queue.add(event(i));
    finishRegular({ action: "done", delivered: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(sent.map((s) => s.keepalive)).toEqual([false, true]);
    expect(sent[1]?.n).toHaveLength(22);
    expect(queue.snapshot().events.map((e) => e.properties.n)).toEqual([22, 23, 24]);
  });

  it("never throws, even when send() does", () => {
    const queue = createQueue(() => {
      throw new Error("broken");
    });
    queue.add(event(1));
    expect(() => {
      queue.sendBeforeClose();
    }).not.toThrow();
  });
});

describe("fetchTransport with keepalive", () => {
  it("passes keepalive to fetch only when asked", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({})));
    const request: TransportRequest = {
      url: "https://collector.test/v1/batch",
      writeKey: "wk_test",
      batch: takeBatch(
        [buildEvent("note_saved", {}, undefined, freshState)],
        "2026-12-23T12:00:00Z",
      ),
    };

    await fetchTransport(fetchImpl).send({ ...request, keepalive: true });
    await fetchTransport(fetchImpl).send(request);

    expect(fetchImpl.mock.calls.map(([, init]) => init?.keepalive)).toEqual([true, undefined]);
  });
});
