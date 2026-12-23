import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/index.js";
import { decodePath } from "../src/personal-data.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

const setup = () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const transport = memoryTransport();
  const client = createClient({ ...config, transport });
  const warnings = () => warning.mock.calls.map((call) => String(call[0]));
  return { transport, client, warnings };
};
const onPage = (pathname: string) => {
  vi.stubGlobal("location", { pathname });
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("an email in a property", () => {
  it("leaves out that property and still sends the event", async () => {
    const { transport, client, warnings } = setup();

    client.track("invite_sent", { note: "invite ada@example.com today", count: 2 });
    await client.flush();

    expect(transport.events[0]?.properties).toEqual({ count: 2 });
    expectMatchesSchema(transport.events[0]);
    expect(warnings()).toEqual([
      "[web-analytics-sdk] properties.note contained an email, so invite_sent was sent without it. Fix it where it's set.",
    ]);
  });

  it("warns once per field per client", async () => {
    const { client, warnings } = setup();

    client.track("invite_sent", { note: "ada@example.com" });
    client.track("invite_sent", { note: "bob@example.org" });
    client.track("search_submitted", { query: "ada@example.com" });
    await client.flush();

    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toContain("properties.query");
  });

  it.each([
    ["a key named like personal data", { email: "yes", phone_number: "hidden" }],
    ["a phone number", { note: "call +1 555 123 4567" }],
    ["an @ that isn't an email", { note: "meet @ 5pm", handle: "@ada" }],
    ["a number or boolean", { count: 1, ok: true, none: null }],
  ])("keeps %s", async (_case, properties) => {
    const { transport, client, warnings } = setup();

    client.track("note_saved", properties);
    await client.flush();

    expect(transport.events[0]?.properties).toEqual(properties);
    expect(warnings()).toEqual([]);
  });
});

describe("an email in the page", () => {
  it.each([
    ["written plainly", "/users/ada@example.com"],
    ["with @ written as %40", "/users/ada%40example.com"],
    ["with a lowercase %40", "/users/ada%40Example.COM/edit"],
    ["in a malformed path", "/files/%E0%A4%A/ada%40example.com"],
    ["after a stray %", "/discount/100%/ada%40example.com"],
  ])("%s: sends page as null", async (_case, pathname) => {
    onPage(pathname);
    const { transport, client, warnings } = setup();

    client.track("page_viewed");
    await client.flush();

    expect(transport.events[0]?.page).toBeNull();
    expectMatchesSchema(transport.events[0]);
    expect(warnings()).toEqual([
      "[web-analytics-sdk] page contained an email, so page_viewed was sent with page null. Fix it where it's set.",
    ]);
  });

  it.each([
    ["a normal path", "/delegates/d_456"],
    ["a malformed path without an email", "/discount/100%"],
    ["encoded text without an email", "/search/caf%C3%A9"],
  ])("keeps %s", async (_case, pathname) => {
    onPage(pathname);
    const { transport, client, warnings } = setup();

    client.track("page_viewed");
    await client.flush();

    expect(transport.events[0]?.page).toBe(pathname);
    expect(warnings()).toEqual([]);
  });
});

describe("decodePath", () => {
  it.each([
    ["/users/ada%40example.com", "/users/ada@example.com"],
    ["/search/caf%C3%A9", "/search/café"],
    ["/files/%E0%A4%A/ada%40example.com", "/files/%E0%A4%A/ada@example.com"],
    ["/discount/100%", "/discount/100%"],
    ["%", "%"],
  ])("decodes %s without throwing", (path, decoded) => {
    expect(decodePath(path)).toBe(decoded);
  });
});

describe("an email in traits.role", () => {
  it("leaves out the role and still sends the event with the user", async () => {
    const { transport, client, warnings } = setup();

    client.identify("u_123", { role: "ada@example.com" });
    client.track("csv_exported");
    client.track("csv_exported");
    await client.flush();

    expect(transport.events[0]?.user_id).toBe("u_123");
    expect(transport.events[0]?.context).not.toHaveProperty("traits");
    expectMatchesSchema(transport.events[0]);
    expect(warnings()).toEqual([
      "[web-analytics-sdk] traits.role contained an email, so csv_exported was sent without it. Fix it where it's set.",
    ]);
  });
});

describe("warnings", () => {
  it("never print the email itself", async () => {
    onPage("/users/ada%40example.com");
    const { client, warnings } = setup();

    client.identify("u_123", { role: "ada@example.com" });
    client.track("invite_sent", { note: "invite ada@example.com" });
    await client.flush();

    expect(warnings()).toHaveLength(3);
    for (const message of warnings()) expect(message).not.toMatch(/ada|@|%40/);
  });
});
