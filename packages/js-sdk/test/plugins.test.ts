import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClientWith } from "../src/client.js";
import type { Plugin, PluginContext } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

/** A plugin that hands its context to the test and records when it's stopped. */
function spyPlugin() {
  const state: { context?: PluginContext; starts: number; stops: number } = { starts: 0, stops: 0 };
  const plugin: Plugin = (context) => {
    state.starts++;
    state.context = context;
    return () => {
      state.stops++;
    };
  };
  return { plugin, state };
}

const started = vi.hoisted(() => ({ plugins: [] as Plugin[] }));
vi.mock("../src/autocapture.js", () => ({
  get AUTOCAPTURE_PLUGINS() {
    return started.plugins;
  },
}));

beforeEach(() => {
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  started.plugins = [];
});

describe("plugins on a client", () => {
  it("start with autocapture: true, and send through the client", async () => {
    const { plugin, state } = spyPlugin();
    const transport = memoryTransport();
    const client = createClientWith({ ...config, transport, autocapture: true }, [plugin]);

    state.context?.track("page_viewed", { navigation_type: "first_load" });
    await client.flush();

    expect(state.starts).toBe(1);
    expect(transport.events.map((event) => event.name)).toEqual(["page_viewed"]);
  });

  it("don't start by default for createClient()", () => {
    const { plugin, state } = spyPlugin();
    createClientWith({ ...config, transport: memoryTransport() }, [plugin]);
    expect(state.starts).toBe(0);
  });

  it("don't start without a window", () => {
    vi.unstubAllGlobals();
    const { plugin, state } = spyPlugin();
    createClientWith({ ...config, transport: memoryTransport(), autocapture: true }, [plugin]);
    expect(state.starts).toBe(0);
  });

  it("stop with stopAutocapture(), once, and can't track after", async () => {
    const { plugin, state } = spyPlugin();
    const transport = memoryTransport();
    const client = createClientWith({ ...config, transport, autocapture: true }, [plugin]);

    client.stopAutocapture();
    client.stopAutocapture();
    state.context?.track("page_viewed");
    await client.flush();

    expect(state.stops).toBe(1);
    expect(transport.requests).toHaveLength(0);
  });

  it("skip a plugin that throws on start, with a warning, and start the others", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { plugin, state } = spyPlugin();
    const broken: Plugin = () => {
      throw new Error("no history API");
    };

    createClientWith({ ...config, transport: memoryTransport(), autocapture: true }, [
      broken,
      plugin,
    ]);

    expect(state.starts).toBe(1);
    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual([
      "[web-analytics-sdk] an automatic event couldn't start (no history API), so it's off.",
    ]);
  });

  it("never throw when a plugin's stop does", () => {
    const client = createClientWith(
      { ...config, transport: memoryTransport(), autocapture: true },
      [
        () => () => {
          throw new Error("oops");
        },
      ],
    );
    expect(() => {
      client.stopAutocapture();
    }).not.toThrow();
  });

  it("warn once per message", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { plugin, state } = spyPlugin();
    createClientWith({ ...config, transport: memoryTransport(), autocapture: true }, [plugin]);

    state.context?.warn("something went wrong");
    state.context?.warn("something went wrong");

    expect(warning).toHaveBeenCalledOnce();
  });

  it("are off, with a warning, when autocapture isn't a boolean", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { plugin, state } = spyPlugin();
    createClientWith(
      { ...config, transport: memoryTransport(), autocapture: "yes" as unknown as boolean },
      [plugin],
    );
    expect(state.starts).toBe(0);
    expect(String(warning.mock.calls[0]?.[0])).toContain("autocapture must be true or false");
  });
});

describe("plugins on the default client", () => {
  const freshSdk = async () => {
    vi.resetModules();
    return import("../src/index.js");
  };

  it("start by default with init()", async () => {
    const { plugin, state } = spyPlugin();
    started.plugins = [plugin];
    const sdk = await freshSdk();

    sdk.init({ ...config, transport: memoryTransport() });

    expect(state.starts).toBe(1);
  });

  it("start with init({ autocapture: undefined }), as when a setting is missing", async () => {
    const { plugin, state } = spyPlugin();
    started.plugins = [plugin];
    const sdk = await freshSdk();
    const settings: { autocapture?: boolean } = {};

    sdk.init({ ...config, transport: memoryTransport(), autocapture: settings.autocapture });

    expect(state.starts).toBe(1);
  });

  it("stay off with init({ autocapture: false })", async () => {
    const { plugin, state } = spyPlugin();
    started.plugins = [plugin];
    const sdk = await freshSdk();

    sdk.init({ ...config, transport: memoryTransport(), autocapture: false });

    expect(state.starts).toBe(0);
  });

  it("stop on the old client when init() runs again, as in React Strict Mode", async () => {
    const { plugin, state } = spyPlugin();
    started.plugins = [plugin];
    const sdk = await freshSdk();

    sdk.init({ ...config, transport: memoryTransport() });
    sdk.init({ ...config, transport: memoryTransport() });

    expect(state).toMatchObject({ starts: 2, stops: 1 });
  });
});
