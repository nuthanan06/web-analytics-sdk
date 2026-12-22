/// <reference types="node" />
// End to end: the SDK's real fetch transport against the real stub collector.
// Needs uv (https://docs.astral.sh/uv/), which installs the stub's Python and dependencies itself.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildEvent } from "../src/event.js";
import { MAX_EVENT_BYTES } from "../src/prepare.js";
import { freshState, propertiesOfSize } from "./sizes.js";
import {
  createClient,
  fetchTransport,
  identify,
  init,
  SDK_VERSION,
  track,
  type AnalyticsEvent,
  type BatchResponse,
  type Transport,
} from "../src/index.js";

const stubDir = fileURLToPath(new URL("../../../stub-collector", import.meta.url));
let stub: ChildProcess | undefined;
let endpoint = "";

beforeAll(async () => {
  const port = await freePort();
  endpoint = `http://127.0.0.1:${String(port)}`;
  let output = "";
  stub = spawn("uv", ["run", "--locked", "--quiet", "python", "-m", "stub_collector"], {
    cwd: stubDir,
    env: { ...process.env, STUB_PORT: String(port), STUB_WRITE_KEYS: "wk_test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  stub.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  stub.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const failed = new Promise<never>((_resolve, reject) => {
    stub?.on("error", (error) => {
      reject(new Error(`Couldn't start the stub collector (is uv installed?): ${error.message}`));
    });
    stub?.on("exit", (code) => {
      reject(new Error(`The stub collector exited with code ${String(code)}:\n${output}`));
    });
  });
  // The first run also installs the stub's dependencies, so allow time for that.
  await Promise.race([waitForHealthy(`${endpoint}/healthz`, 90_000), failed]);
}, 120_000);

afterAll(async () => {
  if (!stub || stub.exitCode !== null) return;
  stub.removeAllListeners("exit");
  // Wait for it to shut down, so no stub outlives the test run.
  const exited = new Promise((resolve) => stub?.once("exit", resolve));
  stub.kill();
  await exited;
});

describe("against the stub collector", () => {
  it("the stub rejects an event with an email, sent straight through fetchTransport", async () => {
    // The SDK removes emails before sending, so this goes around it to check the stub's own rule.
    const event = buildEvent("search_submitted", { query: "invite ada@example.com" }, undefined, {
      userId: null,
      sessionId: "8f14e45f-ceea-4e7a-8b7c-1d2b3c4d5e6f",
      traits: undefined,
      appVersion: undefined,
    });
    const response = await fetchTransport().send({
      url: `${endpoint}/v1/batch`,
      writeKey: "wk_test",
      batch: { sent_at: new Date().toISOString(), events_dropped: 0, events: [event] },
    });

    expect(response.status).toBe(200);
    const body = response.body as BatchResponse;
    expect(body.accepted).toBe(0);
    expect(body.rejected).toEqual([
      {
        event_id: event.event_id,
        reason: "personal_data",
        detail: "properties.query: contains an email address",
      },
    ]);
  });

  it("the stub counts an event's size as the SDK does", async () => {
    // "é" is 2 bytes in UTF-8, so this fails if either side counts characters or escapes.
    const atLimit = buildEvent(
      "note_saved",
      propertiesOfSize(MAX_EVENT_BYTES, "é"),
      undefined,
      freshState,
    );
    const over = buildEvent(
      "note_saved",
      propertiesOfSize(MAX_EVENT_BYTES + 1, "é"),
      undefined,
      freshState,
    );
    const response = await fetchTransport().send({
      url: `${endpoint}/v1/batch`,
      writeKey: "wk_test",
      batch: { sent_at: new Date().toISOString(), events_dropped: 0, events: [atLimit, over] },
    });

    expect(response.status).toBe(200);
    const body = response.body as BatchResponse;
    expect(body.accepted).toBe(1);
    expect(body.rejected).toEqual([
      {
        event_id: over.event_id,
        reason: "bad_envelope",
        detail: "event is 32769 bytes; the limit is 32768",
      },
    ]);
  });

  it("an event tracked with an email in a property is stored without it", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const responses: unknown[] = [];
    const fetching = fetchTransport();
    const recording: Transport = {
      async send(request) {
        const response = await fetching.send(request);
        responses.push(response);
        return response;
      },
    };

    await createClient({ endpoint, writeKey: "wk_test", transport: recording }).track(
      "invite_sent",
      { note: "invite ada@example.com", count: 2 },
    );

    expect(responses[0]).toMatchObject({ status: 200, body: { accepted: 1, rejected: [] } });
    const stored = (await storedEvents()).find((e) => e.name === "invite_sent");
    expect(stored?.properties).toEqual({ count: 2 });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it("init(), identify() and track() store a full envelope at the stub", async () => {
    init({ endpoint, writeKey: "wk_test", appVersion: "1.4.2" });
    identify("u_123", { role: "admin" });
    await track("delegate_assigned", { count: 1 }, { target: { type: "delegate", id: "d_456" } });

    const stored = await storedEvents();
    const event = stored.find((e) => e.name === "delegate_assigned");
    expect(event).toMatchObject({
      name: "delegate_assigned",
      source: "client",
      user_id: "u_123",
      target_type: "delegate",
      target_id: "d_456",
      schema_version: 1,
      context: { sdk_version: SDK_VERSION, app_version: "1.4.2", traits: { role: "admin" } },
      properties: { count: 1 },
    });
    expect(event?.session_id).toEqual(expect.any(String));
    expect(event?.received_at).toEqual(expect.any(String));
  });
});

type StoredEvent = AnalyticsEvent & { received_at?: string };

async function storedEvents(): Promise<StoredEvent[]> {
  const response = await fetch(`${endpoint}/debug/events`);
  const body = (await response.json()) as { events: StoredEvent[] };
  return body.events;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no free port"));
      });
    });
  });
}

async function waitForHealthy(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`The stub collector didn't answer ${url} in time`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
