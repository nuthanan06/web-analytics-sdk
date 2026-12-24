// The track() cases in shared-tests/track-cases.json, which the Python SDK runs too, so both apply
// the same rules.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createClient, type Properties } from "../src/index.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

interface TrackCase {
  description: string;
  track: { name: string; properties?: Properties; target?: { type: string; id: string } };
  expect: {
    sent: boolean;
    properties?: Properties;
    target_type?: string | null;
    target_id?: string | null;
  };
}

const { cases } = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../shared-tests/track-cases.json"), "utf8"),
) as { cases: TrackCase[] };

describe("shared track() cases", () => {
  it.each(cases.map((c) => [c.description, c] as const))("%s", async (_description, c) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = memoryTransport();
    const client = createClient({
      endpoint: "https://collector.test",
      writeKey: "wk_test",
      transport,
    });

    const { name, properties, target } = c.track;
    client.track(name, properties, target ? { target } : {});
    await client.flush();

    const [event, ...rest] = transport.events;
    expect(rest).toEqual([]);
    if (!c.expect.sent) {
      expect(event).toBeUndefined();
      return;
    }
    expect(event).toBeDefined();
    if (!event) return;
    expectMatchesSchema(event);
    const fields: Partial<TrackCase["expect"]> = { ...c.expect };
    delete fields.sent;
    expect(event).toMatchObject(fields);
    if (c.expect.properties) expect(event.properties).toEqual(c.expect.properties);
    vi.restoreAllMocks();
  });
});
