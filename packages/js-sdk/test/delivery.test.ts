import { afterEach, describe, expect, it, vi } from "vitest";
import { nextStep } from "../src/client.js";
import { buildEvent } from "../src/event.js";
import { createClient, type Batch, type TransportResponse } from "../src/index.js";
import type { SendResult } from "../src/queue.js";
import { memoryTransport } from "../src/testing.js";
import { createWarnOncePerKey } from "../src/warn.js";
import { freshState } from "./sizes.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const batchOf = (count: number): Batch => ({
  sent_at: new Date().toISOString(),
  events_dropped: 0,
  events: Array.from({ length: count }, () =>
    buildEvent("note_saved", {}, undefined, freshState),
  ) as Batch["events"],
});

describe("nextStep, following the status table", () => {
  it.each<[string, TransportResponse, number, SendResult, string | undefined]>([
    [
      "200: remove the batch",
      { status: 200, body: null },
      3,
      { action: "done", delivered: true },
      undefined,
    ],
    [
      "400: drop it",
      { status: 400, body: null },
      3,
      { action: "done", delivered: false },
      "the collector answered 400, so a batch of 3 events was dropped.",
    ],
    [
      "401: stop",
      { status: 401, body: null },
      3,
      { action: "stop" },
      "the collector answered 401 (bad write key), so sending stopped until the next page load. Events are kept.",
    ],
    ["413: split", { status: 413, body: null }, 3, { action: "split" }, undefined],
    [
      "413 for one event: drop it",
      { status: 413, body: null },
      1,
      { action: "done", delivered: false },
      "the collector answered 413 to a single event, so it was dropped.",
    ],
    [
      "429 with Retry-After: wait that long",
      { status: 429, body: null, retryAfter: 7 },
      3,
      { action: "retry", waitMs: 7000 },
      "the collector answered 429, so the batch will be sent again.",
    ],
    [
      "429 without: back off",
      { status: 429, body: null },
      3,
      { action: "retry" },
      "the collector answered 429, so the batch will be sent again.",
    ],
    [
      "500: back off",
      { status: 500, body: null },
      3,
      { action: "retry" },
      "the collector answered 500, so the batch will be sent again.",
    ],
    [
      "503 with Retry-After: still back off",
      { status: 503, body: null, retryAfter: 60 },
      3,
      { action: "retry" },
      "the collector answered 503, so the batch will be sent again.",
    ],
    [
      "any other status, like a 400",
      { status: 302, body: null },
      1,
      { action: "done", delivered: false },
      "the collector answered 302, so a batch of 1 event was dropped.",
    ],
  ])("%s", (_case, response, count, step, message) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(nextStep(response, batchOf(count), createWarnOncePerKey())).toEqual(step);
    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual(
      message === undefined ? [] : [`[web-analytics-sdk] ${message}`],
    );
  });
});

describe("a client whose collector is struggling", () => {
  it("sends the same events again after a 500, and they arrive", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const statuses = [500, 500];
    const transport = memoryTransport((request) => ({
      status: statuses.shift() ?? 200,
      body: { accepted: request.batch.events.length, duplicates: 0, rejected: [] },
    }));
    const client = createClient({
      endpoint: "https://collector.test",
      writeKey: "wk_test",
      transport,
    });

    client.track("csv_exported");
    await client.flush();
    await vi.advanceTimersByTimeAsync(2000);
    expect(transport.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000);

    expect(transport.requests).toHaveLength(3);
    const ids = transport.requests.map((request) => request.batch.events[0].event_id);
    expect(new Set(ids).size).toBe(1);
  });

  it("splits a batch after a 413", async () => {
    const statuses = [413];
    const transport = memoryTransport(() => ({ status: statuses.shift() ?? 200, body: null }));
    const client = createClient({
      endpoint: "https://collector.test",
      writeKey: "wk_test",
      transport,
    });

    for (let i = 0; i < 6; i++) client.track("csv_exported");
    await client.flush();

    expect(transport.requests.map((request) => request.batch.events.length)).toEqual([6, 3, 3]);
  });
});
