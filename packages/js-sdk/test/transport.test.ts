import { afterEach, describe, expect, it, vi } from "vitest";
import type { Batch } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { fetchTransport, parseRetryAfter, type TransportRequest } from "../src/transport.js";

const batch: Batch = {
  sent_at: "2026-12-22T14:02:15.000Z",
  events_dropped: 0,
  events: [
    {
      event_id: "6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a",
      name: "csv_exported",
      source: "client",
      user_id: null,
      session_id: null,
      target_type: null,
      target_id: null,
      page: "/delegates",
      timestamp: "2026-12-22T14:02:11.120Z",
      schema_version: 1,
      context: { sdk_version: "0.0.0" },
      properties: { row_count: 42 },
    },
  ],
};
const request: TransportRequest = {
  url: "https://collector.test/v1/batch",
  writeKey: "wk_test",
  batch,
};

describe("fetchTransport", () => {
  it("POSTs the batch as JSON with the write key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ accepted: 1 })));

    await fetchTransport(fetchImpl).send(request);

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://collector.test/v1/batch");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "Content-Type": "application/json", "X-Write-Key": "wk_test" });
    expect(typeof init?.body).toBe("string");
    expect(JSON.parse(init?.body as string)).toEqual(batch);
  });

  it("resolves with error statuses instead of throwing", async () => {
    const fetchImpl = () =>
      Promise.resolve(Response.json({ error: "rate_limited" }, { status: 429 }));
    await expect(fetchTransport(fetchImpl).send(request)).resolves.toEqual({
      status: 429,
      body: { error: "rate_limited" },
    });
  });

  it("gives a null body when the response isn't JSON", async () => {
    const fetchImpl = () => Promise.resolve(new Response("Bad Gateway", { status: 502 }));
    await expect(fetchTransport(fetchImpl).send(request)).resolves.toEqual({
      status: 502,
      body: null,
    });
  });

  it("rejects on a network error", async () => {
    const fetchImpl = () => Promise.reject(new TypeError("Failed to fetch"));
    await expect(fetchTransport(fetchImpl).send(request)).rejects.toThrow("Failed to fetch");
  });

  it("uses the global fetch by default", async () => {
    const globalFetch = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({})));
    vi.stubGlobal("fetch", globalFetch);
    try {
      await fetchTransport().send(request);
      expect(globalFetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("fetchTransport and slow or busy collectors", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A fetch that never answers, but stops when its signal aborts, as fetch does. */
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason as Error);
      });
    });

  it("gives up after 10 seconds", async () => {
    vi.useFakeTimers();
    const sending = fetchTransport(hangingFetch).send(request);
    const outcome = expect(sending).rejects.toThrow("no answer within 10 seconds");

    await vi.advanceTimersByTimeAsync(9999);
    let settled = false;
    void sending.catch(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await outcome;
  });

  it("leaves no timer behind after an answer", async () => {
    vi.useFakeTimers();
    await fetchTransport(() => Promise.resolve(Response.json({}))).send(request);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes on Retry-After in seconds", async () => {
    const fetchImpl = () =>
      Promise.resolve(Response.json({}, { status: 429, headers: { "Retry-After": "7" } }));
    await expect(fetchTransport(fetchImpl).send(request)).resolves.toEqual({
      status: 429,
      body: {},
      retryAfter: 7,
    });
  });
});

describe("parseRetryAfter", () => {
  it.each([
    ["seconds", "120", 120],
    ["zero", "0", 0],
    ["spaces", " 5 ", 5],
    ["missing", null, undefined],
    ["nonsense", "soon", undefined],
    ["a negative number", "-3", undefined],
    ["a fraction", "1.5", undefined],
  ])("%s", (_case, header, seconds) => {
    expect(parseRetryAfter(header)).toBe(seconds);
  });

  it("turns an HTTP date into seconds from now", () => {
    vi.useFakeTimers({ now: new Date("2026-12-23T12:00:00Z") });
    expect(parseRetryAfter("Wed, 23 Dec 2026 12:00:30 GMT")).toBe(30);
    expect(parseRetryAfter("Wed, 23 Dec 2026 11:00:00 GMT")).toBe(0);
    vi.useRealTimers();
  });
});

describe("memoryTransport", () => {
  it("records requests and answers like a collector that accepts everything", async () => {
    const transport = memoryTransport();

    const response = await transport.send(request);

    expect(response).toEqual({ status: 200, body: { accepted: 1, duplicates: 0, rejected: [] } });
    expect(transport.requests).toEqual([request]);
    expect(transport.events.map((event) => event.name)).toEqual(["csv_exported"]);
  });

  it("answers with whatever respond returns", async () => {
    const transport = memoryTransport(() => ({ status: 500, body: null }));
    await expect(transport.send(request)).resolves.toEqual({ status: 500, body: null });
  });

  it("turns a respond that throws into a rejection, like fetch on a network error", async () => {
    const transport = memoryTransport(() => {
      throw new TypeError("Failed to fetch");
    });

    let sending: Promise<unknown> | undefined;
    expect(() => (sending = transport.send(request))).not.toThrow();
    await expect(sending).rejects.toThrow("Failed to fetch");
    expect(transport.requests).toHaveLength(1);
  });

  it("records a copy, so changing the request later doesn't change the record", async () => {
    const transport = memoryTransport();
    const sent: TransportRequest = structuredClone(request);

    await transport.send(sent);
    sent.batch.events.length = 0;

    expect(transport.events).toHaveLength(1);
    expect(transport.requests[0]).toEqual(request);
  });
});
