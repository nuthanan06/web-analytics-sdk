import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type Properties, type Target } from "../src/index.js";
import { buildEvent } from "../src/event.js";
import { trackProblem } from "../src/shape.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema, matchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const eventState = {
  userId: null,
  traits: undefined,
  appVersion: undefined,
  sessionId: crypto.randomUUID(),
};

type Outcome = "sent" | "rejected by the schema" | "changed in transit";

/** [description, name, properties, target, outcome]: what an app might pass to track() from JavaScript. */
const cases: [string, unknown, unknown, unknown, Outcome][] = [
  ["a plain event", "csv_exported", {}, undefined, "sent"],
  [
    "every kind of property value",
    "csv_exported",
    { a: "x", b: 1.5, c: true, d: null },
    undefined,
    "sent",
  ],
  [
    "a property set to undefined, which is left out",
    "csv_exported",
    { note: undefined },
    undefined,
    "sent",
  ],
  ["a target", "delegate_assigned", {}, { type: "delegate", id: "d_456" }, "sent"],
  ["a 64-character name", `a_${"b".repeat(62)}`, {}, undefined, "sent"],
  ["a 65-character name", `a_${"b".repeat(63)}`, {}, undefined, "rejected by the schema"],
  ["a name without an underscore", "hello", {}, undefined, "rejected by the schema"],
  ["a name in camelCase", "csvExported", {}, undefined, "rejected by the schema"],
  ["a name with a trailing underscore", "csv_", {}, undefined, "rejected by the schema"],
  ["a name that isn't a string", 42, {}, undefined, "rejected by the schema"],
  ["an empty name", "", {}, undefined, "rejected by the schema"],
  ["64 properties", "csv_exported", numbered(64), undefined, "sent"],
  ["65 properties", "csv_exported", numbered(65), undefined, "rejected by the schema"],
  ["a camelCase key", "csv_exported", { rowCount: 1 }, undefined, "rejected by the schema"],
  [
    "a key starting with a digit",
    "csv_exported",
    { "1st": 1 },
    undefined,
    "rejected by the schema",
  ],
  [
    "a 65-character key",
    "csv_exported",
    { [`k${"x".repeat(64)}`]: 1 },
    undefined,
    "rejected by the schema",
  ],
  ["a 1024-character string", "csv_exported", { note: "x".repeat(1024) }, undefined, "sent"],
  [
    "a 1025-character string",
    "csv_exported",
    { note: "x".repeat(1025) },
    undefined,
    "rejected by the schema",
  ],
  [
    "a nested object",
    "csv_exported",
    { filters: { status: "open" } },
    undefined,
    "rejected by the schema",
  ],
  ["an array value", "csv_exported", { tags: ["a"] }, undefined, "rejected by the schema"],
  // The schema can't catch these: the data would change before it got there.
  [
    "NaN, which JSON turns into null",
    "csv_exported",
    { ratio: NaN },
    undefined,
    "changed in transit",
  ],
  [
    "Infinity, which JSON turns into null",
    "csv_exported",
    { ratio: Infinity },
    undefined,
    "changed in transit",
  ],
];

describe("what the SDK sends always matches the schema", () => {
  it.each(cases)("%s: %s", (_case, name, properties, target, outcome) => {
    const problem = trackProblem(name, properties);
    // Built as track() would build it, then through JSON as fetch would send it.
    const event = buildEvent(
      name as string,
      properties as Properties,
      target as Target,
      eventState,
    );
    const sent: unknown = JSON.parse(JSON.stringify(event));

    if (outcome === "sent") {
      expect(problem).toBeUndefined();
      expectMatchesSchema(sent);
      expectMatchesSchema(event);
    } else {
      expect(problem).toEqual(expect.any(String));
      // Dropped only when the schema would reject it too, or when it would arrive changed.
      expect(matchesSchema(sent)).toBe(outcome === "changed in transit");
    }
  });
});

describe("properties that aren't a plain object", () => {
  // track() drops these before building an event, so they aren't in the table above.
  it.each([
    ["an array", ["rows"]],
    ["null", null],
    ["a string", "rows"],
    ["a number", 42],
  ])("drops %s", (_case, properties) => {
    expect(trackProblem("csv_exported", properties)).toBe("properties must be a plain object");
  });
});

describe("track() with an event the collector would reject", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops it and warns with the problem", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported", { tags: ["a", "b"] } as unknown as Properties);
    await client.flush();

    expect(transport.requests).toHaveLength(0);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "[web-analytics-sdk] track() was dropped: properties.tags must be a string, number, boolean or null; nested objects and arrays aren't allowed.",
    );
  });

  it("warns once per problem, not once per event", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const client = createClient({ ...config, transport: memoryTransport() });

    client.track("hello");
    client.track("hello");
    client.track("csv_exported", { ratio: NaN });
    await client.flush();

    expect(warning).toHaveBeenCalledTimes(2);
  });

  it("replaces half an emoji and leaves whole ones alone", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("note_saved", { cut: "hi 😀".slice(0, 4), whole: "hi 😀" });
    await client.flush();

    expect(transport.events[0]?.properties).toEqual({ cut: "hi \uFFFD", whole: "hi 😀" });
  });

  it("still sends the valid events around it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });

    client.track("csv_exported");
    client.track("hello");
    client.track("delegate_assigned", {}, { target: { type: "delegate", id: "d_456" } });
    await client.flush();

    expect(transport.events.map((event) => event.name)).toEqual([
      "csv_exported",
      "delegate_assigned",
    ]);
    for (const event of transport.events) expectMatchesSchema(event);
  });
});

/** n properties p0, p1, ... with numeric values. */
function numbered(n: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${String(i)}`, i]));
}
