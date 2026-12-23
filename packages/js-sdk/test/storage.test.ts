import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEvent } from "../src/event.js";
import { createClient, type AnalyticsEvent, type TransportResponse } from "../src/index.js";
import { createQueueStore } from "../src/storage.js";
import { memoryTransport } from "../src/testing.js";
import { createWarnOncePerKey } from "../src/warn.js";
import { fakeStorage } from "./fake-storage.js";
import { freshState } from "./sizes.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const url = "https://collector.test/v1/batch";
const prefix = `web-analytics-sdk:queue:wk_test@${url}#`;

let storage: Storage;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00.000Z") });
  storage = fakeStorage();
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every saved queue, by key. */
function savedQueues(): Map<string, { events: AnalyticsEvent[]; dropped: number }> {
  const queues = new Map<string, { events: AnalyticsEvent[]; dropped: number }>();
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i) ?? "";
    queues.set(key, JSON.parse(storage.getItem(key) ?? "null") as never);
  }
  return queues;
}

const savedEventCount = () =>
  [...savedQueues().values()].reduce((sum, queue) => sum + queue.events.length, 0);

/** Leave a queue in storage, as an earlier page load would have. */
function leave(key: string, events: AnalyticsEvent[], extra: Record<string, unknown> = {}) {
  storage.setItem(key, JSON.stringify({ url, writeKey: "wk_test", dropped: 0, events, ...extra }));
}

const note = (n: number) => buildEvent("note_saved", { n }, undefined, freshState);
const down = (): TransportResponse => ({ status: 503, body: null });

describe("saving the queue", () => {
  it("copies every waiting event to localStorage, under a key naming the collector", () => {
    const client = createClient({ ...config, transport: memoryTransport() });
    client.track("csv_exported");

    const saved = [...savedQueues()];
    expect(saved).toHaveLength(1);
    const [key, queue] = saved[0] ?? ["", { events: [] }];
    expect(key.startsWith(prefix)).toBe(true);
    expect(queue.events.map((event) => event.name)).toEqual(["csv_exported"]);
  });

  it("includes the batch being sent", async () => {
    let finish: (response: TransportResponse) => void = () => undefined;
    const transport = memoryTransport(() => new Promise((resolve) => (finish = resolve)));
    const client = createClient({ ...config, transport });

    for (let i = 0; i < 20; i++) client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.requests).toHaveLength(1);
    expect(savedEventCount()).toBe(20);

    finish({ status: 200, body: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(savedEventCount()).toBe(0);
  });

  it("saves at most once a second", async () => {
    const setItem = vi.spyOn(storage, "setItem");
    const client = createClient({ ...config, transport: memoryTransport() });

    for (let i = 0; i < 10; i++) client.track("csv_exported");
    expect(setItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(setItem).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(setItem).toHaveBeenCalledTimes(2);

    // The later save has every event, not just the first.
    expect(savedEventCount()).toBe(10);
  });

  it("removes its key once everything is delivered", async () => {
    const client = createClient({ ...config, transport: memoryTransport() });
    client.track("csv_exported");
    await client.flush();
    await vi.advanceTimersByTimeAsync(1000);

    expect(storage.length).toBe(0);
  });

  it("gives each page load its own key, so tabs don't overwrite each other", () => {
    const first = createClient({ ...config, transport: memoryTransport() });
    const second = createClient({ ...config, transport: memoryTransport() });
    first.track("csv_exported");
    second.track("csv_exported");

    const keys = [...savedQueues().keys()];
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it("keeps the events of a queue that stopped, for the next page load", async () => {
    silencedWarn();
    const client = createClient({
      ...config,
      transport: memoryTransport(() => ({ status: 401, body: null })),
    });
    client.track("csv_exported");
    await client.flush();
    await vi.advanceTimersByTimeAsync(5000);

    expect(savedEventCount()).toBe(1);
  });
});

describe("taking over events left by earlier page loads", () => {
  it("sends them, keeping their event_id, and removes their keys", async () => {
    const left = [note(1), note(2)];
    leave(`${prefix}earlier-page`, left);
    const transport = memoryTransport();

    const client = createClient({ ...config, transport });
    await client.flush();

    expect(transport.events.map((event) => event.event_id)).toEqual(
      left.map((event) => event.event_id),
    );
    expect(storage.getItem(`${prefix}earlier-page`)).toBeNull();
  });

  it("sends them straight away, without waiting 5 seconds", async () => {
    leave(`${prefix}earlier-page`, [note(1)]);
    const transport = memoryTransport();

    createClient({ ...config, transport });
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.requests).toHaveLength(1);
  });

  it("takes over several page loads, sending an event left twice only once", async () => {
    const shared = note(1);
    leave(`${prefix}a`, [shared, note(2)]);
    leave(`${prefix}b`, [shared, note(3)]);
    const transport = memoryTransport();

    await createClient({ ...config, transport }).flush();

    expect(transport.events.map((event) => event.properties.n).sort()).toEqual([1, 2, 3]);
  });

  it("carries on reporting what they dropped", async () => {
    leave(`${prefix}a`, [note(1)], { dropped: 4 });
    const transport = memoryTransport();

    await createClient({ ...config, transport }).flush();

    expect(transport.requests[0]?.batch.events_dropped).toBe(4);
  });

  it.each([
    ["another endpoint", { endpoint: "https://other.test" }],
    ["another write key", { writeKey: "wk_other" }],
  ])("leaves events for %s alone", async (_case, other) => {
    leave(`${prefix}a`, [note(1)]);
    const transport = memoryTransport();

    await createClient({ ...config, ...other, transport }).flush();

    expect(transport.requests).toHaveLength(0);
    expect(storage.getItem(`${prefix}a`)).not.toBeNull();
  });

  it("ignores an entry whose collector doesn't match its key", async () => {
    leave(`${prefix}a`, [note(1)], { url: "https://other.test/v1/batch" });
    const transport = memoryTransport();

    await createClient({ ...config, transport }).flush();

    expect(transport.requests).toHaveLength(0);
  });

  it("sends them again after a page load that sent them but lost the reply", async () => {
    // The first page load's events stay saved until a 200, so the next one resends them.
    const first = createClient({ ...config, transport: memoryTransport(down) });
    silencedWarn();
    first.track("csv_exported");
    await first.flush();
    const [sent] = [...savedQueues().values()].flatMap((queue) => queue.events);

    const transport = memoryTransport();
    await createClient({ ...config, transport }).flush();

    expect(transport.events.map((event) => event.event_id)).toContain(sent?.event_id);
  });
});

describe("storage that can't be used", () => {
  it.each([
    ["is missing", () => vi.stubGlobal("localStorage", undefined)],
    [
      "throws when read (blocked by privacy settings)",
      () => {
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          get() {
            throw new DOMException("The operation is insecure.", "SecurityError");
          },
        });
      },
    ],
    [
      "throws on every call",
      () => {
        const fail = () => {
          throw new DOMException("denied", "SecurityError");
        };
        vi.stubGlobal("localStorage", {
          get length(): number {
            return fail();
          },
          key: fail,
          getItem: fail,
          setItem: fail,
          removeItem: fail,
          clear: fail,
        });
      },
    ],
  ])("still sends events when localStorage %s", async (_case, breakStorage) => {
    silencedWarn();
    breakStorage();
    const transport = memoryTransport();

    const client = createClient({ ...config, transport });
    client.track("csv_exported");
    await client.flush();

    expect(transport.events).toHaveLength(1);
    Reflect.deleteProperty(globalThis, "localStorage");
  });

  it("warns once when storage is full, and keeps going in memory", async () => {
    const warning = silencedWarn();
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(1000);
    client.track("csv_exported");
    await client.flush();

    expect(transport.events).toHaveLength(2);
    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual([
      "[web-analytics-sdk] couldn't save unsent events (The quota has been exceeded.), so they're kept in memory only.",
    ]);
  });

  it.each([
    ["isn't JSON", "{not json"],
    ["isn't an object", "42"],
    ["has no events list", JSON.stringify({ url, writeKey: "wk_test", events: "none" })],
  ])("ignores and removes a saved queue that %s", async (_case, value) => {
    storage.setItem(`${prefix}a`, value);
    const transport = memoryTransport();

    await createClient({ ...config, transport }).flush();

    expect(transport.requests).toHaveLength(0);
    expect(storage.getItem(`${prefix}a`)).toBeNull();
  });

  it("skips saved events that aren't events, and sends the rest", async () => {
    leave(`${prefix}a`, [note(1), "junk", null, { name: "no_id" }] as AnalyticsEvent[]);
    const transport = memoryTransport();

    await createClient({ ...config, transport }).flush();

    expect(transport.events.map((event) => event.properties.n)).toEqual([1]);
  });
});

describe("createQueueStore", () => {
  it("names the write key and batch URL in its key, and ends in an ID of its own", () => {
    const store = createQueueStore(url, "wk_test", createWarnOncePerKey());
    expect(store.key).toMatch(new RegExp(`^${escape(prefix)}[0-9a-f-]{36}$`));
  });

  it("saves at once when asked to, without waiting for the second to pass", () => {
    const store = createQueueStore(url, "wk_test", createWarnOncePerKey());
    store.save(() => ({ events: [note(1)], dropped: 0 }));
    store.saveNow({ events: [note(1), note(2)], dropped: 0 });

    expect(savedQueues().get(store.key)?.events).toHaveLength(2);
  });
});

function silencedWarn() {
  return vi.spyOn(console, "warn").mockImplementation(() => undefined);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
