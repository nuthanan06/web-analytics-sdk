// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsEvent, Client } from "../src/index.js";
import { safePath } from "../src/page-views.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const clients: Client[] = [];
let readyState: DocumentReadyState = "complete";

beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, "", "/start");
  readyState = "complete";
  Object.defineProperty(document, "readyState", { configurable: true, get: () => readyState });
  setNavigationTiming(812.6);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stopAutocapture();
  vi.restoreAllMocks();
});

function setNavigationTiming(loadEventEnd: number | undefined): void {
  Object.defineProperty(performance, "getEntriesByType", {
    configurable: true,
    value: (type: string) =>
      type === "navigation" && loadEventEnd !== undefined ? [{ loadEventEnd }] : [],
  });
}

/** A fresh copy of the SDK, as on a new page load, with init() called on it. */
async function load(options: { autocapture?: boolean } = {}) {
  vi.resetModules();
  const sdk = await import("../src/index.js");
  const transport = memoryTransport();
  const init = () => {
    const client = sdk.init({ ...config, transport, ...options });
    clients.push(client);
    return client;
  };
  init();
  return {
    init,
    transport,
    /**
     * The page_viewed events sent so far, each once. A second init() takes over the first
     * client's saved queue, so an event can be sent twice; the collector stores it once.
     */
    views: async (): Promise<AnalyticsEvent[]> => {
      await tick();
      for (const client of clients) await client.flush();
      const byId = new Map(transport.events.map((event) => [event.event_id, event]));
      return [...byId.values()].filter((event) => event.name === "page_viewed");
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const finishLoading = async () => {
  readyState = "complete";
  window.dispatchEvent(new Event("load"));
  await tick();
};
const summary = (events: AnalyticsEvent[]) =>
  events.map((event) => ({ page: event.page, ...event.properties }));

describe("the first load", () => {
  it("is sent after the load event, with its load time from navigation timing", async () => {
    readyState = "loading";
    const { views } = await load();
    expect(await views()).toEqual([]);

    await finishLoading();

    const sent = await views();
    expect(summary(sent)).toEqual([
      { page: "/start", navigation_type: "first_load", referrer_page: null, load_ms: 813 },
    ]);
    expectMatchesSchema(sent[0]);
  });

  it("is sent straight away when the page has already loaded", async () => {
    const { views } = await load();
    expect(summary(await views())).toEqual([
      { page: "/start", navigation_type: "first_load", referrer_page: null, load_ms: 813 },
    ]);
  });

  it("has load_ms null without navigation timing", async () => {
    setNavigationTiming(undefined);
    const { views } = await load();
    expect((await views())[0]?.properties.load_ms).toBeNull();
  });

  it("is sent first, with the page that loaded, when the route changes before the load", async () => {
    readyState = "loading";
    const { views } = await load();

    history.pushState(null, "", "/delegates");
    await finishLoading();

    expect(summary(await views())).toEqual([
      { page: "/start", navigation_type: "first_load", referrer_page: null, load_ms: null },
      {
        page: "/delegates",
        navigation_type: "client_route",
        referrer_page: "/start",
        load_ms: null,
      },
    ]);
  });

  it("still waits for the load when replaceState keeps the path, as Next.js does", async () => {
    readyState = "loading";
    const { views } = await load();

    history.replaceState({ scroll: 0 }, "", "/start?tab=all");
    await finishLoading();

    expect(summary(await views())).toEqual([
      { page: "/start", navigation_type: "first_load", referrer_page: null, load_ms: 813 },
    ]);
  });

  it("is sent once under React Strict Mode's double init, by the second client", async () => {
    readyState = "loading";
    const { init, views } = await load();
    init();

    await finishLoading();
    history.pushState(null, "", "/delegates");

    expect((await views()).map((event) => event.properties.navigation_type)).toEqual([
      "first_load",
      "client_route",
    ]);
  });

  it("isn't sent again when init() runs again after the load", async () => {
    const { init, views } = await load();
    await tick();
    init();

    expect(await views()).toHaveLength(1);
  });
});

describe("routes in a single-page app", () => {
  it("send one page_viewed per pathname change, with the previous path", async () => {
    const { views } = await load();

    history.pushState(null, "", "/delegates");
    history.pushState(null, "", "/delegates?sort=name"); // same pathname
    history.replaceState(null, "", "/delegates/d_1");
    history.back();
    await new Promise((resolve) => {
      window.addEventListener("popstate", resolve, { once: true });
    });

    expect(summary(await views()).slice(1)).toEqual([
      {
        page: "/delegates",
        navigation_type: "client_route",
        referrer_page: "/start",
        load_ms: null,
      },
      {
        page: "/delegates/d_1",
        navigation_type: "client_route",
        referrer_page: "/delegates",
        load_ms: null,
      },
      // Back from the replaced entry leads to /delegates.
      {
        page: "/delegates",
        navigation_type: "client_route",
        referrer_page: "/delegates/d_1",
        load_ms: null,
      },
    ]);
  });

  it("ignore a popstate that keeps the pathname, like a hash change", async () => {
    const { views } = await load();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(await views()).toHaveLength(1);
  });

  it("send referrer_page null when the previous path holds an email", async () => {
    history.replaceState(null, "", "/invite/ada%40example.com");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { views } = await load();

    history.pushState(null, "", "/delegates");

    const [first, route] = await views();
    expect(first?.page).toBeNull();
    expect(route?.properties.referrer_page).toBeNull();
  });

  it("stop with stopAutocapture()", async () => {
    const { views } = await load();
    await tick();
    for (const client of clients) client.stopAutocapture();

    history.pushState(null, "", "/delegates");

    expect(await views()).toHaveLength(1);
  });

  it("aren't sent with autocapture: false", async () => {
    const { views } = await load({ autocapture: false });
    history.pushState(null, "", "/delegates");
    expect(await views()).toHaveLength(0);
  });
});

describe("the history wrappers", () => {
  it("return what the browser returns, and pass on its errors", async () => {
    await load();
    // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- the point of the test
    expect(history.pushState(null, "", "/a")).toBeUndefined();
    expect(() => {
      history.pushState(null, "", "https://other.test/x");
    }).toThrow();
    expect(location.pathname).toBe("/a");
  });
});

describe("safePath", () => {
  it.each([
    ["/delegates", "/delegates"],
    ["/invite/ada@example.com", null],
    ["/invite/ada%40example.com", null],
    ["/broken/%E0%A4%A/ada%40example.com", null],
    [`/${"x".repeat(1024)}`, null],
  ])("%s", (path, expected) => {
    expect(safePath(path)).toBe(expected);
  });
});
