import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, SDK_VERSION } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createClient().track", () => {
  it("sends events to {endpoint}/v1/batch with the write key", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported", { row_count: 42, format: "csv" });
    await client.flush();

    expect(transport.requests).toHaveLength(1);
    const [request] = transport.requests;
    expect(request?.url).toBe("https://collector.test/v1/batch");
    expect(request?.writeKey).toBe("wk_test");
    expect(request?.batch.events_dropped).toBe(0);
    expect(Date.parse(request?.batch.sent_at ?? "")).not.toBeNaN();
    expect(request?.batch.events).toHaveLength(1);
  });

  it("builds an event that matches the contract", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    client.track("csv_exported", {
      row_count: 42,
      note: null,
    });
    await client.flush();

    const [event] = transport.events;
    expectMatchesSchema(event);
    expect(event).toMatchObject({
      name: "csv_exported",
      source: "client",
      user_id: null,
      target_type: null,
      target_id: null,
      schema_version: 1,
      context: { sdk_version: SDK_VERSION },
      properties: { row_count: 42, note: null },
    });
    expect(event?.session_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("fills page and viewport in a browser", async () => {
    vi.stubGlobal("location", { pathname: "/delegates" });
    vi.stubGlobal("window", { innerWidth: 1440, innerHeight: 900.4 });
    const transport = memoryTransport();

    const client = createClient({ ...config, transport });
    client.track("csv_exported");
    await client.flush();

    const [event] = transport.events;
    expect(event?.page).toBe("/delegates");
    expect(event?.context.viewport).toEqual({ width: 1440, height: 900 });
    expectMatchesSchema(event);
  });

  it("leaves page null and viewport out outside a browser", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    client.track("csv_exported");
    await client.flush();

    const [event] = transport.events;
    expect(event?.page).toBeNull();
    expect(event?.context).not.toHaveProperty("viewport");
  });

  it("gives every event its own id", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    client.track("csv_exported");
    await client.flush();

    const [first, second] = transport.events;
    expect(first?.event_id).not.toBe(second?.event_id);
  });

  it("makes a valid id where crypto.randomUUID is missing (plain-http pages)", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const transport = memoryTransport();

    const client = createClient({ ...config, transport });
    client.track("csv_exported");
    await client.flush();

    const [event] = transport.events;
    expect(event?.event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("copies properties, so later changes don't affect the event", async () => {
    const transport = memoryTransport();
    const properties = { row_count: 42 };

    const client = createClient({ ...config, transport });
    client.track("csv_exported", properties);
    properties.row_count = 0;
    await client.flush();

    expect(transport.events[0]?.properties).toEqual({ row_count: 42 });
  });

  it("drops a trailing slash from the endpoint", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, endpoint: "https://collector.test/", transport });
    client.track("a_b");
    await client.flush();
    expect(transport.requests[0]?.url).toBe("https://collector.test/v1/batch");
  });

  it("never rejects, even when the transport does", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient({
      ...config,
      transport: { send: () => Promise.reject(new TypeError("Failed to fetch")) },
    });
    client.track("csv_exported");
    await expect(client.flush()).resolves.toBeUndefined();
  });
});

describe("delivery problems", () => {
  const silencedWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const messages = (warning: ReturnType<typeof silencedWarn>) =>
    warning.mock.calls.map((call) => String(call[0]));

  /** Answers 200 and rejects every event in the batch. */
  const rejectEverything = memoryTransport((request) => ({
    status: 200,
    body: {
      accepted: 0,
      duplicates: 0,
      rejected: request.batch.events.map((event) => ({
        event_id: event.event_id,
        reason: "bad_envelope",
        detail: "name: should match the object_action pattern",
      })),
    },
  }));

  it("stops sending after a 401, keeping events, and warns once", async () => {
    const warning = silencedWarn();
    const transport = memoryTransport(() => ({ status: 401, body: null }));
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    await client.flush();
    client.track("csv_exported");
    await client.flush();

    expect(transport.requests).toHaveLength(1);
    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector answered 401 (bad write key), so sending stopped until the next page load. Events are kept.",
    ]);
  });

  it("drops a batch the collector can't read, warning once for each status", async () => {
    const warning = silencedWarn();
    const statuses = [400, 418, 400];
    const transport = memoryTransport(() => ({ status: statuses.shift() ?? 200, body: null }));
    const client = createClient({ ...config, transport });

    for (let i = 0; i < 3; i++) {
      client.track("csv_exported");
      client.track("csv_exported");
      await client.flush();
    }

    expect(transport.requests).toHaveLength(3);
    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector answered 400, so a batch of 2 events was dropped.",
      "[web-analytics-sdk] the collector answered 418, so a batch of 2 events was dropped.",
    ]);
  });

  it("warns once on a network error, with its message, and flush() still resolves", async () => {
    vi.useFakeTimers();
    const warning = silencedWarn();
    const client = createClient({
      ...config,
      transport: memoryTransport(() => {
        throw new TypeError("Failed to fetch");
      }),
    });

    client.track("csv_exported");
    await expect(client.flush()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);

    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] sending failed (Failed to fetch), so the batch will be sent again.",
    ]);
    vi.useRealTimers();
  });

  it("logs nothing about rejections when debug is off", async () => {
    const warning = silencedWarn();
    const client = createClient({ ...config, transport: rejectEverything });
    client.track("csv_exported");
    await client.flush();
    expect(warning).not.toHaveBeenCalled();
  });

  it("logs each rejected event with its name, reason and detail when debug is on", async () => {
    const warning = silencedWarn();
    const client = createClient({ ...config, transport: rejectEverything, debug: true });
    client.track("csv_exported");
    await client.flush();
    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector rejected csv_exported: bad_envelope (name: should match the object_action pattern)",
    ]);
  });

  it("logs nothing for a 200 with no rejections, even with debug on", async () => {
    const warning = silencedWarn();
    const client = createClient({ ...config, transport: memoryTransport(), debug: true });
    client.track("csv_exported");
    await client.flush();
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", null],
    ["not an object", "ok"],
    ["rejected not a list", { rejected: "none" }],
    ["malformed rejection", { rejected: [{ reason: 42 }] }],
  ])("ignores a 200 body it can't read (%s)", async (_case, body) => {
    const warning = silencedWarn();
    const client = createClient({
      ...config,
      transport: memoryTransport(() => ({ status: 200, body })),
      debug: true,
    });
    client.track("csv_exported");
    await expect(client.flush()).resolves.toBeUndefined();
    expect(warning).not.toHaveBeenCalled();
  });
});

describe("init and track (the default client)", () => {
  // Each test gets a fresh copy of the module, so the default client starts unset.
  const freshSdk = async () => {
    vi.resetModules();
    return import("../src/index.js");
  };

  it("sends through the client init() made", async () => {
    const sdk = await freshSdk();
    const transport = memoryTransport();

    sdk.init({ ...config, transport });
    sdk.track("csv_exported", { row_count: 1 });
    await sdk.flush();

    expect(transport.events.map((event) => event.name)).toEqual(["csv_exported"]);
  });

  it("drops events tracked before init(), warning once", async () => {
    const sdk = await freshSdk();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    sdk.track("csv_exported");
    sdk.track("csv_exported");
    await sdk.flush();

    expect(warning).toHaveBeenCalledOnce();
    expect(String(warning.mock.calls[0]?.[0])).toContain("before init()");
  });

  it("uses the newest client when init() is called again", async () => {
    const sdk = await freshSdk();
    const first = memoryTransport();
    const second = memoryTransport();

    sdk.init({ ...config, transport: first });
    sdk.init({ ...config, transport: second });
    sdk.track("csv_exported");
    await sdk.flush();

    expect(first.requests).toHaveLength(0);
    expect(second.requests).toHaveLength(1);
  });
});
