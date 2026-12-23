import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/index.js";
import { eventBytes, MAX_EVENT_BYTES } from "../src/prepare.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";
import { propertiesOfSize } from "./sizes.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };

const setup = () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const transport = memoryTransport();
  const client = createClient({ ...config, transport });
  const warnings = () => warning.mock.calls.map((call) => String(call[0]));
  return { transport, client, warnings };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an event's size", () => {
  // UTF-8 counts "x" as 1 byte, "é" as 2 and an emoji as 4.
  it.each([
    ["ASCII", "x"],
    ["2-byte characters", "é"],
    ["emoji", "😀"],
  ])("with %s, exactly 32 KB is sent", async (_case, fill) => {
    const { transport, client, warnings } = setup();

    client.track("note_saved", propertiesOfSize(MAX_EVENT_BYTES, fill));
    await client.flush();

    expect(transport.events).toHaveLength(1);
    const [event] = transport.events;
    expect(event && eventBytes(event)).toBe(32_768);
    expectMatchesSchema(event);
    expect(warnings()).toEqual([]);
  });

  it.each([
    ["ASCII", "x"],
    ["2-byte characters", "é"],
    ["emoji", "😀"],
  ])("with %s, one byte more is dropped, with a warning", async (_case, fill) => {
    const { transport, client, warnings } = setup();

    client.track("note_saved", propertiesOfSize(MAX_EVENT_BYTES + 1, fill));
    await client.flush();

    expect(transport.requests).toHaveLength(0);
    expect(warnings()).toEqual([
      "[web-analytics-sdk] note_saved was dropped: it's 32769 bytes, over the collector's limit of 32768. Send fewer or shorter properties.",
    ]);
  });

  it("warns once per event name per client", async () => {
    const { client, warnings } = setup();
    const tooBig = propertiesOfSize(MAX_EVENT_BYTES + 1, "x");

    client.track("note_saved", tooBig);
    client.track("note_saved", tooBig);
    client.track("draft_saved", tooBig);
    await client.flush();

    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toContain("draft_saved was dropped");
  });

  it("is checked after emails are removed, so removing one can bring it under", async () => {
    const { transport, client, warnings } = setup();
    // Exactly the limit, plus a property that will be removed for its email.
    const properties = { ...propertiesOfSize(MAX_EVENT_BYTES, "x"), contact: "ada@example.com" };

    client.track("note_saved", properties);
    await client.flush();

    expect(transport.events).toHaveLength(1);
    expect(transport.events[0]?.properties).not.toHaveProperty("contact");
    expect(warnings()).toEqual([expect.stringContaining("properties.contact contained an email")]);
  });

  it("doesn't stop the next, smaller event", async () => {
    const { transport, client } = setup();

    client.track("note_saved", propertiesOfSize(MAX_EVENT_BYTES + 1, "x"));
    client.track("note_saved", { short: "fine" });
    await client.flush();

    expect(transport.events.map((event) => event.properties)).toEqual([{ short: "fine" }]);
  });
});
