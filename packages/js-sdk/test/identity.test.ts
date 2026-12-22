import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

const setup = (extra: { appVersion?: string } = {}) => {
  const transport = memoryTransport();
  const client = createClient({ ...config, ...extra, transport });
  return { transport, client };
};
const silencedWarn = () => vi.spyOn(console, "warn").mockImplementation(() => undefined);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("identify", () => {
  it("leaves user_id null before identify", async () => {
    const { transport, client } = setup();
    await client.track("csv_exported");
    expect(transport.events[0]?.user_id).toBeNull();
    expect(transport.events[0]?.context).not.toHaveProperty("traits");
  });

  it("puts the user ID and traits on every later event", async () => {
    const { transport, client } = setup();

    client.identify("u_123", { role: "admin" });
    await client.track("csv_exported");
    await client.track("delegate_assigned");

    for (const event of transport.events) {
      expect(event.user_id).toBe("u_123");
      expect(event.context.traits).toEqual({ role: "admin" });
      expectMatchesSchema(event);
    }
  });

  it("keeps the traits when the same user is identified again without them", async () => {
    const { transport, client } = setup();

    client.identify("u_123", { role: "admin" });
    client.identify("u_123");
    await client.track("csv_exported");

    expect(transport.events[0]?.context.traits).toEqual({ role: "admin" });
  });

  it("drops the old traits when a different user is identified", async () => {
    const { transport, client } = setup();

    client.identify("u_123", { role: "admin" });
    client.identify("u_456");
    await client.track("csv_exported");

    expect(transport.events[0]?.user_id).toBe("u_456");
    expect(transport.events[0]?.context).not.toHaveProperty("traits");
  });

  it("keeps only allowed traits", async () => {
    const { transport, client } = setup();

    // Apps calling from JavaScript can pass anything.
    client.identify("u_123", { role: "admin", email: "ada@example.com" } as { role: string });
    await client.track("csv_exported");

    expect(transport.events[0]?.context.traits).toEqual({ role: "admin" });
  });

  it.each([
    ["an empty role", ""],
    ["a role over 64 characters", "r".repeat(65)],
    ["a role that isn't a string", 7],
  ])("leaves out %s, with a warning", async (_case, role) => {
    const warning = silencedWarn();
    const { transport, client } = setup();

    client.identify("u_123", { role } as { role: string });
    await client.track("csv_exported");

    expect(transport.events[0]?.user_id).toBe("u_123");
    expect(transport.events[0]?.context).not.toHaveProperty("traits");
    expect(warning).toHaveBeenCalledOnce();
    expectMatchesSchema(transport.events[0]);
  });

  it.each([
    ["an email", "ada@example.com"],
    ["an empty ID", ""],
    ["an ID over 128 characters", "u".repeat(129)],
    ["an ID that isn't a string", 123],
  ])("ignores %s, with a warning", async (_case, userId) => {
    const warning = silencedWarn();
    const { transport, client } = setup();

    client.identify(userId as string);
    await client.track("csv_exported");

    expect(transport.events[0]?.user_id).toBeNull();
    expect(warning).toHaveBeenCalledOnce();
  });

  it("keeps the previous user when a later identify is ignored", async () => {
    silencedWarn();
    const { transport, client } = setup();

    client.identify("u_123");
    client.identify("ada@example.com");
    await client.track("csv_exported");

    expect(transport.events[0]?.user_id).toBe("u_123");
  });
});

describe("reset", () => {
  it("forgets the user and traits", async () => {
    const { transport, client } = setup();

    client.identify("u_123", { role: "admin" });
    client.reset();
    await client.track("csv_exported");

    expect(transport.events[0]?.user_id).toBeNull();
    expect(transport.events[0]?.context).not.toHaveProperty("traits");
  });
});

describe("track's target option", () => {
  it("fills target_type and target_id", async () => {
    const { transport, client } = setup();

    await client.track("delegate_assigned", {}, { target: { type: "delegate", id: "d_456" } });

    expect(transport.events[0]).toMatchObject({ target_type: "delegate", target_id: "d_456" });
    expectMatchesSchema(transport.events[0]);
  });

  it("leaves them null without a target", async () => {
    const { transport, client } = setup();
    await client.track("csv_exported");
    expect(transport.events[0]).toMatchObject({ target_type: null, target_id: null });
  });
});

describe("appVersion", () => {
  it("is sent as context.app_version", async () => {
    const { transport, client } = setup({ appVersion: "1.4.2" });
    await client.track("csv_exported");
    expect(transport.events[0]?.context.app_version).toBe("1.4.2");
    expectMatchesSchema(transport.events[0]);
  });

  it("is left out when not set", async () => {
    const { transport, client } = setup();
    await client.track("csv_exported");
    expect(transport.events[0]?.context).not.toHaveProperty("app_version");
  });

  it.each([
    ["empty", ""],
    ["over 64 characters", "1".repeat(65)],
  ])("is left out when %s, with one warning", async (_case, appVersion) => {
    const warning = silencedWarn();
    const { transport, client } = setup({ appVersion });

    await client.track("csv_exported");
    await client.track("csv_exported");

    expect(transport.events[0]?.context).not.toHaveProperty("app_version");
    expect(warning).toHaveBeenCalledOnce();
    expectMatchesSchema(transport.events[0]);
  });
});

describe("the default client", () => {
  const freshSdk = async () => {
    vi.resetModules();
    return import("../src/index.js");
  };

  it("identify and reset go through the client init() made", async () => {
    const sdk = await freshSdk();
    const transport = memoryTransport();
    sdk.init({ ...config, transport });

    sdk.identify("u_123", { role: "admin" });
    await sdk.track("csv_exported", {}, { target: { type: "delegate", id: "d_456" } });
    sdk.reset();
    await sdk.track("csv_exported");

    expect(transport.events.map((event) => event.user_id)).toEqual(["u_123", null]);
    expect(transport.events[0]?.target_id).toBe("d_456");
  });

  it("identify, track and reset before init() are ignored, with one warning", async () => {
    const sdk = await freshSdk();
    const warning = silencedWarn();

    sdk.identify("u_123");
    await sdk.track("csv_exported");
    sdk.reset();

    expect(warning).toHaveBeenCalledOnce();
    expect(String(warning.mock.calls[0]?.[0])).toContain("identify() was called before init()");
  });
});
