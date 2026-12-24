// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactEmails } from "../src/checks.js";
import type { AnalyticsEvent, Client } from "../src/index.js";
import { MAX_ERRORS_PER_PAGE, sourcePath } from "../src/js-errors.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const clients: Client[] = [];

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stopAutocapture();
  vi.restoreAllMocks();
});

/** A fresh SDK, as on a new page load, with automatic events on. */
async function load() {
  vi.resetModules();
  const sdk = await import("../src/index.js");
  const transport = memoryTransport();
  const client = sdk.createClient({ ...config, transport, autocapture: true });
  clients.push(client);
  return {
    client,
    errors: async (): Promise<AnalyticsEvent[]> => {
      await client.flush();
      return transport.events.filter((event) => event.name === "js_error");
    },
  };
}

const throwUncaught = (init: ErrorEventInit) => window.dispatchEvent(new ErrorEvent("error", init));
const rejectUnhandled = (reason: unknown) =>
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));

describe("js_error", () => {
  it("is sent for an uncaught error, with its message, script path and line", async () => {
    const { errors } = await load();

    throwUncaught({
      message: "Uncaught TypeError: x is undefined",
      filename: "https://app.test/_next/static/chunks/app.js?v=3",
      lineno: 42,
      error: new TypeError("x is undefined"),
    });

    const sent = await errors();
    expect(sent.map((event) => event.properties)).toEqual([
      {
        message: "Uncaught TypeError: x is undefined",
        source: "/_next/static/chunks/app.js",
        line: 42,
      },
    ]);
    expectMatchesSchema(sent[0]);
  });

  it("is sent for an unhandled rejection, without a source or line", async () => {
    const { errors } = await load();

    rejectUnhandled(new Error("request failed"));
    rejectUnhandled("plain string reason");
    rejectUnhandled({ message: "an object with a message" });
    rejectUnhandled({ code: 7 });
    rejectUnhandled(null);
    rejectUnhandled(Object.assign(new RangeError(), { message: { code: 7 } }));

    expect((await errors()).map((event) => event.properties)).toEqual([
      { message: "request failed", source: null, line: null },
      { message: "plain string reason", source: null, line: null },
      { message: "an object with a message", source: null, line: null },
      { message: "a non-error value was thrown (object)", source: null, line: null },
      { message: "a non-error value was thrown (null)", source: null, line: null },
      { message: "RangeError", source: null, line: null },
    ]);
  });

  it("is sent, not the SDK's own crash, for a value that throws when it's read", async () => {
    const { errors } = await load();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("no access");
        },
      },
    );

    rejectUnhandled(hostile);

    expect((await errors()).map((event) => event.properties.message)).toEqual([
      "a non-error value was thrown (object)",
    ]);
  });

  it("cuts the message to 1,024 characters", async () => {
    const { errors } = await load();
    throwUncaught({ message: "e".repeat(5000) });
    expect((await errors())[0]?.properties.message).toHaveLength(1024);
  });

  // The email search used to run on the whole message first: 100,000 characters froze the page
  // for about 9 seconds.
  it("handles a very long unbroken message quickly", { timeout: 1000 }, async () => {
    const { errors } = await load();
    throwUncaught({ message: "A".repeat(100_000) });
    expect((await errors())[0]?.properties.message).toBe("A".repeat(1024));
  });

  it("replaces an email that crosses the 1,024 mark, so no part of it is sent", async () => {
    const { errors } = await load();
    throwUncaught({ message: `${"e".repeat(1010)} ada.lovelace@example.com ${"e".repeat(5000)}` });
    expect((await errors())[0]?.properties.message).toBe(
      `${"e".repeat(1010)} [email] ${"e".repeat(5)}`,
    );
  });

  it("never sends an email in the message, and keeps the rest of it", async () => {
    const { errors } = await load();
    throwUncaught({ message: "No account for ada@example.com (code 3)" });
    expect((await errors())[0]?.properties.message).toBe("No account for [email] (code 3)");
  });

  it("sends the same error once per page load", async () => {
    const { errors } = await load();
    for (let i = 0; i < 5; i++) throwUncaught({ message: "boom", filename: "/app.js", lineno: 1 });
    throwUncaught({ message: "boom", filename: "/app.js", lineno: 2 });
    expect(await errors()).toHaveLength(2);
  });

  it(`sends at most ${String(MAX_ERRORS_PER_PAGE)} per page load`, async () => {
    const { errors } = await load();
    for (let i = 0; i < 50; i++) throwUncaught({ message: `error ${String(i)}` });
    expect(await errors()).toHaveLength(MAX_ERRORS_PER_PAGE);
  });

  it("keeps the page's count across init() runs, as in React Strict Mode", async () => {
    vi.resetModules();
    const sdk = await import("../src/index.js");
    const transport = memoryTransport();
    clients.push(sdk.init({ ...config, transport }));
    throwUncaught({ message: "boom" });
    const second = sdk.init({ ...config, transport });
    clients.push(second);
    throwUncaught({ message: "boom" });
    await second.flush();

    const ids = new Set(
      transport.events.filter((e) => e.name === "js_error").map((e) => e.event_id),
    );
    expect(ids.size).toBe(1);
  });

  it("leaves the error to the browser and the app's own handlers", async () => {
    await load();
    const appHandler = vi.fn();
    window.addEventListener("error", appHandler);
    const event = new ErrorEvent("error", { message: "boom", cancelable: true });

    window.dispatchEvent(event);

    expect(appHandler).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
    window.removeEventListener("error", appHandler);
  });

  it("stops after stopAutocapture()", async () => {
    const { client, errors } = await load();
    client.stopAutocapture();
    throwUncaught({ message: "boom" });
    expect(await errors()).toEqual([]);
  });
});

describe("sourcePath", () => {
  it.each([
    ["https://app.test/static/app.js?v=1#x", "/static/app.js"],
    ["/static/app.js", "/static/app.js"],
    ["", null],
    [undefined, null],
    ["chrome-extension://abc/content.js", null],
    ["https://app.test/u/ada%40example.com/app.js", null],
  ])("%s", (filename, path) => {
    expect(sourcePath(filename)).toBe(path);
  });
});

describe("redactEmails", () => {
  it("replaces every email and leaves other @ signs", () => {
    expect(redactEmails("a@b.co and c.d@example.org, @handle")).toBe(
      "[email] and [email], @handle",
    );
  });
});
