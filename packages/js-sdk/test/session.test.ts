import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const MINUTE = 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A sessionStorage stand-in: a Map behind the Storage methods the SDK uses. */
function fakeStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => {
      items.clear();
    },
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

/** A client that tracks one event and returns its session ID. */
const sessionOfNextEvent = async (
  client: ReturnType<typeof createClient>,
  transport: ReturnType<typeof memoryTransport>,
) => {
  client.track("csv_exported");
  await client.flush();
  return transport.events.at(-1)?.session_id;
};

const setup = () => {
  const transport = memoryTransport();
  return { transport, client: createClient({ ...config, transport }) };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-22T14:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sessions", () => {
  it("gives events in the same visit the same session ID", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    vi.advanceTimersByTime(5 * MINUTE);
    const second = await sessionOfNextEvent(client, transport);

    expect(first).toMatch(UUID);
    expect(second).toBe(first);
    expectMatchesSchema(transport.events[0]);
  });

  it("keeps the session across a refresh, through sessionStorage", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    const before = setup();
    const first = await sessionOfNextEvent(before.client, before.transport);

    // A refresh: a new client on the same page's storage.
    const after = setup();
    expect(await sessionOfNextEvent(after.client, after.transport)).toBe(first);
  });

  it("starts a new session after 30 minutes with no events", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    vi.advanceTimersByTime(29 * MINUTE);
    const stillFirst = await sessionOfNextEvent(client, transport);
    vi.advanceTimersByTime(30 * MINUTE);
    const second = await sessionOfNextEvent(client, transport);

    expect(stillFirst).toBe(first);
    expect(second).not.toBe(first);
    expect(second).toMatch(UUID);
  });

  it("measures the 30 minutes from the last event, not the first", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    const { transport, client } = setup();

    const ids = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await sessionOfNextEvent(client, transport));
      vi.advanceTimersByTime(20 * MINUTE);
    }

    expect(new Set(ids).size).toBe(1);
  });

  it("starts a new session on reset()", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    client.reset();
    const second = await sessionOfNextEvent(client, transport);

    expect(second).not.toBe(first);
    expect(second).toMatch(UUID);
  });

  it("ignores a stored session that isn't well formed", async () => {
    const storage = fakeStorage();
    storage.setItem("web_analytics_session", '{"id":"not-a-uuid","lastEventAt":0}');
    vi.stubGlobal("sessionStorage", storage);
    const { transport, client } = setup();

    expect(await sessionOfNextEvent(client, transport)).toMatch(UUID);
  });

  it("keeps the session in memory without sessionStorage", async () => {
    // Node has no sessionStorage, like server rendering.
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    const second = await sessionOfNextEvent(client, transport);

    expect(first).toMatch(UUID);
    expect(second).toBe(first);
  });

  it("keeps the session when sessionStorage is full", async () => {
    const storage = fakeStorage();
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    vi.stubGlobal("sessionStorage", storage);
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    const second = await sessionOfNextEvent(client, transport);

    expect(first).toMatch(UUID);
    expect(second).toBe(first);
  });

  it("keeps working when sessionStorage throws", async () => {
    const storage = fakeStorage();
    storage.getItem = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    vi.stubGlobal("sessionStorage", storage);
    const { transport, client } = setup();

    const first = await sessionOfNextEvent(client, transport);
    const second = await sessionOfNextEvent(client, transport);

    expect(first).toMatch(UUID);
    expect(second).toBe(first);
  });
});
