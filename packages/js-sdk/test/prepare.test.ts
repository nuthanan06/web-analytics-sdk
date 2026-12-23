import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../src/index.js";
import type { EventState } from "../src/event.js";
import { prepareEvent, type PrepareContext } from "../src/prepare.js";
import { memoryTransport } from "../src/testing.js";
import { createWarnOncePerKey } from "../src/warn.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
const state: EventState = {
  userId: "u_123",
  sessionId: "8f14e45f-ceea-4e7a-8b7c-1d2b3c4d5e6f",
  traits: { role: "admin" },
  appVersion: "1.4.2",
};
const HALF = "hi 😀".slice(0, 4);

const context = () => ({
  eventState: vi.fn<PrepareContext["eventState"]>(() => state),
  warnOnce: vi.fn<PrepareContext["warnOnce"]>(),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prepareEvent", () => {
  it("returns an event ready to send", () => {
    const event = prepareEvent(
      {
        name: "delegate_assigned",
        properties: { count: 1 },
        target: { type: "delegate", id: "d_456" },
      },
      context(),
    );

    expect(event).toMatchObject({
      name: "delegate_assigned",
      user_id: "u_123",
      session_id: state.sessionId,
      target_type: "delegate",
      target_id: "d_456",
      context: { app_version: "1.4.2", traits: { role: "admin" } },
      properties: { count: 1 },
    });
    expectMatchesSchema(event);
  });

  it("drops a bad call before building, so the session isn't touched", () => {
    const client = context();

    const event = prepareEvent({ name: "hello", properties: {}, target: undefined }, client);

    expect(event).toBeUndefined();
    expect(client.eventState).not.toHaveBeenCalled();
    expect(client.warnOnce).toHaveBeenCalledOnce();
  });

  it("leaves out a bad target and still returns the event", () => {
    const client = context();

    const event = prepareEvent(
      { name: "delegate_assigned", properties: {}, target: { type: "delegate", id: "" } },
      client,
    );

    expect(event).toMatchObject({ target_type: null, target_id: null });
    expect(client.warnOnce).toHaveBeenCalledWith("target", expect.stringContaining("target.id"));
  });
});

describe("half an emoji in what the app passes in", () => {
  // Every string the app can pass: a property, the user ID, the role, a target and the app version.
  const trackWith = async (text: string) => {
    const transport = memoryTransport();
    const client = createClient({ ...config, appVersion: `1.0 ${text}`, transport });
    client.identify(`u_${text}`, { role: `admin ${text}` });
    client.track("note_saved", { note: text }, { target: { type: "note", id: `n_${text}` } });
    await client.flush();
    return transport.events[0];
  };

  it("becomes U+FFFD in every string", async () => {
    const event = await trackWith(HALF);

    expect(event).toMatchObject({
      user_id: "u_hi \uFFFD",
      target_id: "n_hi \uFFFD",
      context: { app_version: "1.0 hi \uFFFD", traits: { role: "admin hi \uFFFD" } },
      properties: { note: "hi \uFFFD" },
    });
    expect(JSON.stringify(event)).not.toMatch(/\\ud[89a-f]/i);
    expectMatchesSchema(event);
  });

  it("leaves whole emoji alone", async () => {
    const event = await trackWith("hi 😀");

    expect(event).toMatchObject({
      user_id: "u_hi 😀",
      target_id: "n_hi 😀",
      context: { app_version: "1.0 hi 😀", traits: { role: "admin hi 😀" } },
      properties: { note: "hi 😀" },
    });
    expectMatchesSchema(event);
  });

  it("is fixed at either end of a string", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    client.track("note_saved", {
      low_first: "😀".slice(1) + "ok",
      high_last: "ok" + "😀".slice(0, 1),
    });
    await client.flush();

    expect(transport.events[0]?.properties).toEqual({
      low_first: "\uFFFDok",
      high_last: "ok\uFFFD",
    });
  });
});

describe("createWarnOncePerKey", () => {
  it("warns once per key, and each warner keeps its own keys", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = createWarnOncePerKey();
    const second = createWarnOncePerKey();

    first("a", "one");
    first("a", "one again");
    first("b", "two");
    second("a", "three");

    expect(warning.mock.calls.map((call) => String(call[0]))).toEqual([
      "[web-analytics-sdk] one",
      "[web-analytics-sdk] two",
      "[web-analytics-sdk] three",
    ]);
  });
});
