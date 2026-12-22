/// <reference types="node" />
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, SDK_VERSION, type AnalyticsEvent } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";

// The events the SDK builds must pass the contract itself, not just its TypeScript types.
const schema: unknown = JSON.parse(
  readFileSync(new URL("../../../schema/event.schema.json", import.meta.url), "utf8"),
);
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
addFormats(ajv);
const validateEvent = ajv.compile<AnalyticsEvent>(schema as object);

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createClient().track", () => {
  it("sends one event in its own batch, right away", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    await client.track("csv_exported", { row_count: 42, format: "csv" });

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
    await createClient({ ...config, transport }).track("csv_exported", {
      row_count: 42,
      note: null,
    });

    const [event] = transport.events;
    expect(validateEvent(event), ajv.errorsText(validateEvent.errors)).toBe(true);
    expect(event).toMatchObject({
      name: "csv_exported",
      source: "client",
      user_id: null,
      session_id: null,
      target_type: null,
      target_id: null,
      schema_version: 1,
      context: { sdk_version: SDK_VERSION },
      properties: { row_count: 42, note: null },
    });
  });

  it("fills page and viewport in a browser", async () => {
    vi.stubGlobal("location", { pathname: "/delegates" });
    vi.stubGlobal("window", { innerWidth: 1440, innerHeight: 900.4 });
    const transport = memoryTransport();

    await createClient({ ...config, transport }).track("csv_exported");

    const [event] = transport.events;
    expect(event?.page).toBe("/delegates");
    expect(event?.context.viewport).toEqual({ width: 1440, height: 900 });
    expect(validateEvent(event), ajv.errorsText(validateEvent.errors)).toBe(true);
  });

  it("leaves page null and viewport out outside a browser", async () => {
    const transport = memoryTransport();
    await createClient({ ...config, transport }).track("csv_exported");

    const [event] = transport.events;
    expect(event?.page).toBeNull();
    expect(event?.context).not.toHaveProperty("viewport");
  });

  it("gives every event its own id", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    await client.track("csv_exported");
    await client.track("csv_exported");

    const [first, second] = transport.events;
    expect(first?.event_id).not.toBe(second?.event_id);
  });

  it("makes a valid id where crypto.randomUUID is missing (plain-http pages)", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const transport = memoryTransport();

    await createClient({ ...config, transport }).track("csv_exported");

    const [event] = transport.events;
    expect(event?.event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("copies properties, so later changes don't affect the event", async () => {
    const transport = memoryTransport();
    const properties = { row_count: 42 };

    const sending = createClient({ ...config, transport }).track("csv_exported", properties);
    properties.row_count = 0;
    await sending;

    expect(transport.events[0]?.properties).toEqual({ row_count: 42 });
  });

  it("drops a trailing slash from the endpoint", async () => {
    const transport = memoryTransport();
    await createClient({ ...config, endpoint: "https://collector.test/", transport }).track("a_b");
    expect(transport.requests[0]?.url).toBe("https://collector.test/v1/batch");
  });

  it("never rejects, even when the transport does", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient({
      ...config,
      transport: { send: () => Promise.reject(new TypeError("Failed to fetch")) },
    });
    await expect(client.track("csv_exported")).resolves.toBeUndefined();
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

  it("warns once when the collector answers 401, across two events", async () => {
    const warning = silencedWarn();
    const client = createClient({
      ...config,
      transport: memoryTransport(() => ({ status: 401, body: null })),
    });

    await client.track("csv_exported");
    await client.track("csv_exported");

    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector answered 401, so the event was dropped.",
    ]);
  });

  it("warns once more for each different status", async () => {
    const warning = silencedWarn();
    const statuses = [500, 401, 500];
    const client = createClient({
      ...config,
      transport: memoryTransport(() => ({ status: statuses.shift() ?? 200, body: null })),
    });

    for (let i = 0; i < 3; i++) await client.track("csv_exported");

    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector answered 500, so the event was dropped.",
      "[web-analytics-sdk] the collector answered 401, so the event was dropped.",
    ]);
  });

  it("warns once on a network error, with its message, and still resolves", async () => {
    const warning = silencedWarn();
    const client = createClient({
      ...config,
      transport: memoryTransport(() => {
        throw new TypeError("Failed to fetch");
      }),
    });

    await expect(client.track("csv_exported")).resolves.toBeUndefined();
    await expect(client.track("csv_exported")).resolves.toBeUndefined();

    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] sending failed (Failed to fetch), so the event was dropped.",
    ]);
  });

  it("logs nothing about rejections when debug is off", async () => {
    const warning = silencedWarn();
    await createClient({ ...config, transport: rejectEverything }).track("csv_exported");
    expect(warning).not.toHaveBeenCalled();
  });

  it("logs each rejected event with its name, reason and detail when debug is on", async () => {
    const warning = silencedWarn();
    await createClient({ ...config, transport: rejectEverything, debug: true }).track(
      "csv_exported",
    );
    expect(messages(warning)).toEqual([
      "[web-analytics-sdk] the collector rejected csv_exported: bad_envelope (name: should match the object_action pattern)",
    ]);
  });

  it("logs nothing for a 200 with no rejections, even with debug on", async () => {
    const warning = silencedWarn();
    await createClient({ ...config, transport: memoryTransport(), debug: true }).track(
      "csv_exported",
    );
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
    await expect(client.track("csv_exported")).resolves.toBeUndefined();
    expect(warning).not.toHaveBeenCalled();
  });
});

describe("createClient with a bad config", () => {
  it.each([
    ["no endpoint", { writeKey: "wk_test" }],
    ["endpoint not a URL", { endpoint: "collector.test", writeKey: "wk_test" }],
    ["no write key", { endpoint: "https://collector.test" }],
    ["empty write key", { endpoint: "https://collector.test", writeKey: "" }],
  ])("%s: warns and sends nothing", async (_case, partial) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = memoryTransport();

    // Config usually comes from environment variables, so it can be anything at runtime.
    const client = createClient({ ...(partial as typeof config), transport });
    await client.track("csv_exported");

    expect(transport.requests).toHaveLength(0);
    expect(warning).toHaveBeenCalledOnce();
    expect(String(warning.mock.calls[0]?.[0])).toContain("analytics is turned off");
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
    await sdk.track("csv_exported", { row_count: 1 });

    expect(transport.events.map((event) => event.name)).toEqual(["csv_exported"]);
  });

  it("drops events tracked before init(), warning once", async () => {
    const sdk = await freshSdk();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await sdk.track("csv_exported");
    await sdk.track("csv_exported");

    expect(warning).toHaveBeenCalledOnce();
    expect(String(warning.mock.calls[0]?.[0])).toContain("before init()");
  });

  it("uses the newest client when init() is called again", async () => {
    const sdk = await freshSdk();
    const first = memoryTransport();
    const second = memoryTransport();

    sdk.init({ ...config, transport: first });
    sdk.init({ ...config, transport: second });
    await sdk.track("csv_exported");

    expect(first.requests).toHaveLength(0);
    expect(second.requests).toHaveLength(1);
  });
});
