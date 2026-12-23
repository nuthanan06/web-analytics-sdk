import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonBytes } from "../src/bytes.js";
import { createClient, type TransportResponse } from "../src/index.js";
import { MAX_BATCH_BYTES } from "../src/queue.js";
import { memoryTransport } from "../src/testing.js";
import { propertiesOfSize } from "./sizes.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const ok: TransportResponse = { status: 200, body: { accepted: 0, duplicates: 0, rejected: [] } };

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-22T12:00:00.000Z") });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const batchSizes = (transport: ReturnType<typeof memoryTransport>) =>
  transport.requests.map((request) => request.batch.events.length);

describe("track() and batches", () => {
  it("sends nothing straight away", () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    expect(transport.requests).toHaveLength(0);
  });

  it("makes 3 requests for 50 events: 20, 20, then 10 after 5 seconds", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    for (let i = 0; i < 50; i++) client.track("csv_exported", { row_count: i });
    await vi.advanceTimersByTimeAsync(0);
    expect(batchSizes(transport)).toEqual([20, 20]);

    await vi.advanceTimersByTimeAsync(5000);
    expect(batchSizes(transport)).toEqual([20, 20, 10]);
    expect(transport.events.map((event) => event.properties.row_count)).toEqual(
      Array.from({ length: 50 }, (_, i) => i),
    );
  });

  it("sends nothing before 5 seconds", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(4999);
    expect(transport.requests).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(batchSizes(transport)).toEqual([1]);
  });

  it("sets sent_at when the batch is sent, and keeps each event's own timestamp", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(2000);
    client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(3000);

    const [request] = transport.requests;
    expect(request?.batch.sent_at).toBe("2026-12-22T12:00:05.000Z");
    expect(request?.batch.events.map((event) => event.timestamp)).toEqual([
      "2026-12-22T12:00:00.000Z",
      "2026-12-22T12:00:02.000Z",
    ]);
  });

  it("doesn't start a batch while the one before is still being sent", async () => {
    const finishers: (() => void)[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    const transport = memoryTransport(() => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      return new Promise<TransportResponse>((resolve) =>
        finishers.push(() => {
          inFlight--;
          resolve(ok);
        }),
      );
    });
    const client = createClient({ ...config, transport });

    for (let i = 0; i < 40; i++) client.track("csv_exported");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.requests).toHaveLength(1);

    finishers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.requests).toHaveLength(2);
    finishers.shift()?.();
    await client.flush();

    expect(mostInFlight).toBe(1);
  });

  it("splits a batch that would go over 500 KB", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    const big = propertiesOfSize(32 * 1024, "x");

    for (let i = 0; i < 20; i++) client.track("note_saved", big);
    await client.flush();

    expect(batchSizes(transport)).toEqual([15, 5]);
    for (const { batch } of transport.requests) {
      expect(jsonBytes(batch)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
  });

  it("still sends the next batch after one is dropped, warning once", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const statuses = [400];
    const transport = memoryTransport(() => ({ status: statuses.shift() ?? 200, body: null }));
    const client = createClient({ ...config, transport });

    for (let i = 0; i < 25; i++) client.track("csv_exported");
    await client.flush();

    expect(batchSizes(transport)).toEqual([20, 5]);
    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual([
      "[web-analytics-sdk] the collector answered 400, so a batch of 20 events was dropped.",
    ]);
  });
});

describe("flush()", () => {
  it("sends what's queued now, without waiting 5 seconds", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    client.track("csv_exported");
    await client.flush();

    expect(batchSizes(transport)).toEqual([2]);
  });

  it("makes no request with nothing queued", async () => {
    const transport = memoryTransport();
    await createClient({ ...config, transport }).flush();
    expect(transport.requests).toHaveLength(0);
  });
});

describe("events tracked before a change of user", () => {
  it("keep the user they were tracked with when reset() follows", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.identify("u_123", { role: "admin" });
    client.track("csv_exported");
    client.reset();
    client.track("csv_exported");
    await client.flush();

    const [before, after] = transport.events;
    expect(before?.user_id).toBe("u_123");
    expect(before?.context.traits).toEqual({ role: "admin" });
    expect(after?.user_id).toBeNull();
    expect(after?.session_id).not.toBe(before?.session_id);
  });

  it("are sent by reset() straight away, without it waiting", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.identify("u_123");
    client.track("csv_exported");
    client.reset();
    await vi.advanceTimersByTimeAsync(0);

    expect(batchSizes(transport)).toEqual([1]);
    expect(transport.events[0]?.user_id).toBe("u_123");
  });

  it("keep their user when another user is identified", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.identify("u_1");
    client.track("csv_exported");
    client.identify("u_2");
    client.track("csv_exported");
    await client.flush();

    expect(transport.events.map((event) => event.user_id)).toEqual(["u_1", "u_2"]);
  });
});

describe("flush() on the default client", () => {
  const freshSdk = async () => {
    vi.resetModules();
    return import("../src/index.js");
  };

  it("sends what init()'s client has queued", async () => {
    const sdk = await freshSdk();
    const transport = memoryTransport();
    sdk.init({ ...config, transport });

    sdk.track("csv_exported");
    await sdk.flush();

    expect(transport.requests).toHaveLength(1);
  });

  it("resolves without sending before init()", async () => {
    const sdk = await freshSdk();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(sdk.flush()).resolves.toBeUndefined();
  });

  it("resolves on the no-op client", async () => {
    const sdk = await freshSdk();
    await expect(sdk.noopClient.flush()).resolves.toBeUndefined();
  });
});
