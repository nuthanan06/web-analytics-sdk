import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endpointOf } from "../src/fetch-requests.js";
import type { AnalyticsEvent, Client } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
let clock = 0;
const clients: Client[] = [];

beforeEach(() => {
  clock = 0;
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
  vi.stubGlobal("location", { href: "https://app.test/delegates", pathname: "/delegates" });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stopAutocapture();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * A page whose fetch answers with `respond`, and a fresh SDK with automatic events on. Each
 * request takes `took` milliseconds.
 */
async function page(respond: (input: unknown, init?: RequestInit) => Promise<Response>) {
  const appFetch = vi.fn((input: unknown, init?: RequestInit) => respond(input, init));
  vi.stubGlobal("fetch", appFetch);
  vi.resetModules();
  const sdk = await import("../src/index.js");
  const transport = memoryTransport();
  const client = sdk.createClient({ ...config, transport, autocapture: true });
  clients.push(client);
  return {
    appFetch,
    events: async (): Promise<AnalyticsEvent[]> => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await client.flush();
      return transport.events.filter((event) => event.name.startsWith("api_request"));
    },
  };
}

/** A fetch that answers `status` after `took` milliseconds on the page's clock. */
const answers =
  (status: number, took = 100) =>
  () => {
    clock += took;
    return Promise.resolve(new Response(null, { status }));
  };

describe("api_request_failed", () => {
  it("is sent for a status of 400 or more, with the endpoint, method, status and duration", async () => {
    const { events } = await page(answers(500, 120));

    await fetch("/api/delegates/42", { method: "post" });

    const sent = await events();
    expect(sent.map((event) => [event.name, event.properties])).toEqual([
      [
        "api_request_failed",
        { endpoint: "/api/delegates/:id", method: "POST", status_code: 500, duration_ms: 120 },
      ],
    ]);
    expectMatchesSchema(sent[0]);
  });

  it("is sent with status_code null for a network error", async () => {
    const { events } = await page(() => Promise.reject(new TypeError("Failed to fetch")));

    await expect(fetch("https://api.other.test/v1/users")).rejects.toThrow("Failed to fetch");

    expect((await events()).map((event) => event.properties)).toEqual([
      { endpoint: "/v1/users", method: "GET", status_code: null, duration_ms: 0 },
    ]);
  });

  it("isn't sent for a request the app aborted", async () => {
    const { events } = await page(() =>
      Promise.reject(new DOMException("The operation was aborted.", "AbortError")),
    );
    await expect(fetch("/api/search")).rejects.toThrow("aborted");
    expect(await events()).toEqual([]);
  });

  describe("when the app aborts with a reason, which fetch rejects with", () => {
    /** A fetch that never answers and rejects with the signal's reason, as a browser's does. */
    const waitsForAbort = (input: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        signal?.addEventListener("abort", () => {
          // The reason can be anything, a string included; a browser rejects with it as it is.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          reject(signal.reason);
        });
      });

    it.each([
      ["a string", "unmounted"],
      ["an Error", new Error("cancelled")],
    ])("isn't sent for %s", async (_, reason) => {
      const { events } = await page(waitsForAbort);
      const controller = new AbortController();

      const request = fetch("/api/search", { signal: controller.signal });
      controller.abort(reason);

      await expect(request).rejects.toBe(reason);
      expect(await events()).toEqual([]);
    });

    it("isn't sent when the signal is on a Request", async () => {
      const { events } = await page(waitsForAbort);
      const controller = new AbortController();

      const request = fetch(
        new Request("https://app.test/api/search", { signal: controller.signal }),
      );
      controller.abort("unmounted");

      await expect(request).rejects.toBe("unmounted");
      expect(await events()).toEqual([]);
    });

    it("is sent for a timeout, which is a real failure", async () => {
      const { events } = await page(waitsForAbort);
      const controller = new AbortController();

      const request = fetch("/api/reports", { signal: controller.signal });
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));

      await expect(request).rejects.toThrow("timed out");
      expect((await events()).map((event) => event.properties)).toEqual([
        { endpoint: "/api/reports", method: "GET", status_code: null, duration_ms: 0 },
      ]);
    });
  });

  it("isn't sent for a successful, fast request", async () => {
    const { events } = await page(answers(200));
    await fetch("/api/delegates");
    expect(await events()).toEqual([]);
  });
});

describe("api_request_slow", () => {
  it("is sent for a successful request over 2 seconds", async () => {
    const { events } = await page(answers(200, 2001));

    await fetch(new Request("https://app.test/api/reports?year=2026", { method: "PUT" }));

    expect((await events()).map((event) => [event.name, event.properties])).toEqual([
      [
        "api_request_slow",
        { endpoint: "/api/reports", method: "PUT", status_code: 200, duration_ms: 2001 },
      ],
    ]);
  });

  it("isn't sent at exactly 2 seconds", async () => {
    const { events } = await page(answers(200, 2000));
    await fetch("/api/reports");
    expect(await events()).toEqual([]);
  });

  it("isn't sent as well for a request that failed slowly", async () => {
    const { events } = await page(answers(503, 5000));
    await fetch("/api/reports");
    expect((await events()).map((event) => event.name)).toEqual(["api_request_failed"]);
  });
});

describe("what the app gets back", () => {
  it("is the very promise and response fetch returned", async () => {
    const response = new Response("ok", { status: 404 });
    const answer = Promise.resolve(response);
    const { appFetch } = await page(() => answer);

    const returned = fetch("/api/missing");

    expect(returned).toBe(answer);
    expect(await returned).toBe(response);
    expect(appFetch).toHaveBeenCalledWith("/api/missing");
  });

  it("is the same rejection, which stays the app's to handle", async () => {
    const error = new TypeError("Failed to fetch");
    await page(() => Promise.reject(error));
    await expect(fetch("/api/x")).rejects.toBe(error);
  });
});

describe("requests left out", () => {
  it("leaves out the SDK's own requests, even when they fail", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { appFetch } = await page(answers(500));
    vi.resetModules();
    const sdk = await import("../src/index.js");
    // A client sending with the real fetchTransport, so its batches go through the wrapped fetch.
    const sending = sdk.createClient({ ...config, autocapture: true });
    clients.push(sending);
    const watcher = memoryTransport();
    const watching = sdk.createClient({ ...config, transport: watcher, autocapture: true });
    clients.push(watching);

    sending.track("csv_exported");
    await sending.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await watching.flush();

    expect(appFetch).toHaveBeenCalled();
    expect(watcher.events.filter((event) => event.name.startsWith("api_request"))).toEqual([]);
  });

  it("stops reporting after stopAutocapture()", async () => {
    const { events } = await page(answers(500));
    for (const client of clients) client.stopAutocapture();
    await fetch("/api/x");
    expect(await events()).toEqual([]);
  });
});

describe("endpointOf", () => {
  const base = "https://app.test/delegates";
  it.each([
    ["/api/delegates", "/api/delegates"],
    ["/api/delegates/42/notes/7", "/api/delegates/:id/notes/:id"],
    ["/api/users/6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a", "/api/users/:id"],
    ["/api/users/ada@example.com/invites", "/api/users/:id/invites"],
    ["/api/users/ada%40example.com", "/api/users/:id"],
    ["/api/v2/items?page=3#top", "/api/v2/items"],
    ["https://api.other.test/a/1", "/a/:id"],
    ["relative/path", "/relative/path"],
    ["data:text/plain,hello", null],
    ["blob:https://app.test/6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a", null],
  ])("%s", (url, endpoint) => {
    expect(endpointOf(url, base)).toBe(endpoint);
  });
});
