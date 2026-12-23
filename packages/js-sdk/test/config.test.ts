import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryTransport } from "../src/testing.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

// Setup warnings are once per page, so each test loads a fresh copy of the SDK.
const freshSdk = async () => {
  vi.resetModules();
  return import("../src/index.js");
};
const silencedWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);
const warnings = (spy: ReturnType<typeof silencedWarn>) =>
  spy.mock.calls.map((call) => String(call[0]));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a config that can't work turns analytics off", () => {
  it.each([
    ["no endpoint", { writeKey: "wk_test" }, "endpoint is missing"],
    ["an empty endpoint", { endpoint: "", writeKey: "wk_test" }, "endpoint is missing"],
    [
      "an unset variable in a template string",
      { endpoint: "undefined", writeKey: "wk_test" },
      "endpoint is missing",
    ],
    [
      "an endpoint without a scheme",
      { endpoint: "collector.test", writeKey: "wk_test" },
      "must be an http(s) URL",
    ],
    [
      "a non-http endpoint",
      { endpoint: "ftp://collector.test", writeKey: "wk_test" },
      "must be an http(s) URL",
    ],
    [
      "an endpoint that isn't a string",
      { endpoint: 8000, writeKey: "wk_test" },
      "must be an http(s) URL",
    ],
    [
      "an endpoint with a query string",
      { endpoint: "https://collector.test?env=dev", writeKey: "wk_test" },
      "query string",
    ],
    ["no write key", { endpoint: "https://collector.test" }, "writeKey is missing"],
    [
      "an empty write key",
      { endpoint: "https://collector.test", writeKey: " " },
      "writeKey is missing",
    ],
    [
      "a write key with a newline",
      { endpoint: "https://collector.test", writeKey: "wk_test\n" },
      "can't carry",
    ],
    [
      "a write key that isn't a string",
      { endpoint: "https://collector.test", writeKey: 42 },
      "can't carry",
    ],
    [
      "a transport without send()",
      { ...config, transport: {} },
      "transport has no send() function",
    ],
  ])("%s", async (_case, settings, expected) => {
    const sdk = await freshSdk();
    const warning = silencedWarn();
    const transport = memoryTransport();

    // Settings usually come from environment variables, so they can be anything at runtime.
    const client = sdk.createClient({ transport, ...settings } as unknown as typeof config);
    client.track("csv_exported");
    await client.flush();

    expect(client).toBe(sdk.noopClient);
    expect(transport.requests).toHaveLength(0);
    expect(warnings(warning)).toEqual([expect.stringContaining(expected)]);
    expect(warnings(warning)[0]).toContain("Analytics is turned off.");
  });

  it("names every problem in one warning", async () => {
    const sdk = await freshSdk();
    const warning = silencedWarn();

    sdk.init({} as typeof config);

    expect(warnings(warning)).toEqual([
      "[web-analytics-sdk] endpoint is missing (in Next.js, NEXT_PUBLIC_ANALYTICS_ENDPOINT; in Vite, VITE_ANALYTICS_ENDPOINT); writeKey is missing (in Next.js, NEXT_PUBLIC_ANALYTICS_WRITE_KEY; in Vite, VITE_ANALYTICS_WRITE_KEY). Analytics is turned off.",
    ]);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a string", "https://collector.test"],
  ])("init() with %s doesn't throw", async (_case, settings) => {
    const sdk = await freshSdk();
    const warning = silencedWarn();

    expect(sdk.init(settings as unknown as typeof config)).toBe(sdk.noopClient);
    expect(warnings(warning)).toEqual([
      "[web-analytics-sdk] init() needs { endpoint, writeKey }, so analytics is turned off.",
    ]);
  });
});

describe("an app with no collector configured", () => {
  it("runs normally, with one warning and no network", async () => {
    const sdk = await freshSdk();
    const warning = silencedWarn();
    const fetchSpy = vi.fn(() => Promise.reject(new Error("no network in this test")));
    vi.stubGlobal("fetch", fetchSpy);
    // What a Next.js app passes on a laptop without a .env file: process.env.X! is undefined.
    const env: Record<string, string | undefined> = {};

    // React Strict Mode runs the effect that calls init() twice.
    for (let i = 0; i < 2; i++) {
      sdk.init({
        endpoint: env.NEXT_PUBLIC_ANALYTICS_ENDPOINT as string,
        writeKey: env.NEXT_PUBLIC_ANALYTICS_WRITE_KEY as string,
      });
    }
    sdk.identify("u_123", { role: "admin" });
    sdk.track("csv_exported", { row_count: 42 });
    sdk.track("delegate_assigned", {}, { target: { type: "delegate", id: "d_456" } });
    await sdk.flush();
    sdk.reset();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
    expect(warnings(warning)[0]).toContain("Analytics is turned off.");
  });

  it("the no-op client can't be changed by accident", async () => {
    const { noopClient } = await freshSdk();
    expect(Object.isFrozen(noopClient)).toBe(true);
    expect(() => {
      noopClient.track("csv_exported");
    }).not.toThrow();
    await expect(noopClient.flush()).resolves.toBeUndefined();
  });
});

describe("settings that only turn a feature off", () => {
  it("debug that isn't a boolean warns and stays off", async () => {
    const sdk = await freshSdk();
    const warning = silencedWarn();
    const transport = memoryTransport(() => ({
      status: 200,
      body: {
        accepted: 0,
        duplicates: 0,
        rejected: [{ event_id: null, reason: "bad_envelope", detail: "x" }],
      },
    }));

    const client = sdk.createClient({ ...config, transport, debug: "yes" as unknown as boolean });
    client.track("csv_exported");
    await client.flush();

    expect(transport.requests).toHaveLength(1);
    expect(warnings(warning)).toEqual([
      "[web-analytics-sdk] debug must be true or false, so it's off.",
    ]);
  });

  it.each([
    ["a trailing slash", "https://collector.test/", "https://collector.test/v1/batch"],
    ["a path", "https://example.com/analytics", "https://example.com/analytics/v1/batch"],
    [
      "a path with a trailing slash",
      "https://example.com/analytics/",
      "https://example.com/analytics/v1/batch",
    ],
    ["a port", "http://127.0.0.1:8000", "http://127.0.0.1:8000/v1/batch"],
  ])("an endpoint with %s still works", async (_case, endpoint, url) => {
    const sdk = await freshSdk();
    const transport = memoryTransport();

    const client = sdk.createClient({ endpoint, writeKey: "wk_test", transport });
    client.track("csv_exported");
    await client.flush();

    expect(transport.requests[0]?.url).toBe(url);
  });
});
