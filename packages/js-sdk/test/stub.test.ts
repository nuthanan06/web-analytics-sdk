/// <reference types="node" />
// End to end: the SDK's real fetch transport against the real stub collector.
// Needs uv (https://docs.astral.sh/uv/), which installs the stub's Python and dependencies itself.

import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { jsonBytes } from "../src/bytes.js";
import { buildEvent } from "../src/event.js";
import { MAX_EVENT_BYTES } from "../src/prepare.js";
import { MAX_BATCH_BYTES, takeBatch } from "../src/queue.js";
import { fakeStorage } from "./fake-storage.js";
import { freshState, propertiesOfSize } from "./sizes.js";
import {
  createClient,
  fetchTransport,
  flush,
  identify,
  init,
  SDK_VERSION,
  track,
  type AnalyticsEvent,
  type Batch,
  type BatchResponse,
  type Client,
  type Transport,
  type TransportRequest,
  type TransportResponse,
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

  it("the stub counts a batch's size as the SDK does", async () => {
    // 15 events of 32 KB, then one that brings the body to exactly 512,000 bytes, or one over.
    const sentAt = new Date().toISOString();
    const noteOf = (bytes: number) =>
      buildEvent("note_saved", propertiesOfSize(bytes, "é"), undefined, freshState);
    const full: Batch["events"] = [
      noteOf(MAX_EVENT_BYTES),
      ...Array.from({ length: 14 }, () => noteOf(MAX_EVENT_BYTES)),
    ];
    const room =
      MAX_BATCH_BYTES - jsonBytes({ sent_at: sentAt, events_dropped: 0, events: full }) - 1;
    const batchEndingWith = (bytes: number): Batch => ({
      sent_at: sentAt,
      events_dropped: 0,
      events: [...full, noteOf(bytes)],
    });
    const atLimit = batchEndingWith(room);
    const over = batchEndingWith(room + 1);
    expect(jsonBytes(atLimit)).toBe(MAX_BATCH_BYTES);

    // The queue would send the first as it is and split the second.
    expect(takeBatch(atLimit.events, sentAt).events).toHaveLength(16);
    expect(takeBatch(over.events, sentAt).events).toHaveLength(15);
    const send = (batch: Batch) =>
      fetchTransport().send({ url: `${endpoint}/v1/batch`, writeKey: "wk_test", batch });
    expect((await send(atLimit)).status).toBe(200);
    expect(await send(over)).toMatchObject({
      status: 413,
      body: { detail: "body is 512001 bytes; the limit is 512000" },
    });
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

    const client = createClient({ endpoint, writeKey: "wk_test", transport: recording });
    client.track("invite_sent", { note: "invite ada@example.com", count: 2 });
    await client.flush();

    expect(responses[0]).toMatchObject({ status: 200, body: { accepted: 1, rejected: [] } });
    const stored = (await storedEvents()).find((e) => e.name === "invite_sent");
    expect(stored?.properties).toEqual({ count: 2 });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  it("init(), identify() and track() store a full envelope at the stub", async () => {
    init({ endpoint, writeKey: "wk_test", appVersion: "1.4.2" });
    identify("u_123", { role: "admin" });
    track("delegate_assigned", { count: 1 }, { target: { type: "delegate", id: "d_456" } });
    await flush();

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

describe("against the stub collector in fault mode", () => {
  // Timers are fake so the test can skip the backoff, but the stub answers in real time: each test
  // waits for real answers before it moves the clock on. Requests go over node:http, because
  // Node's built-in fetch stalls for seconds while setTimeout is faked.
  const realSetTimeout = globalThis.setTimeout;

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fetch(`${endpoint}/debug/fault`, { method: "DELETE" });
  });

  async function setFault(fault: { status: number; times?: number; retry_after?: number }) {
    await fetch(`${endpoint}/debug/fault`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(fault),
    });
  }

  /** A client that records every answer it gets from the stub, with fake timers on. */
  function setup(transport?: (answers: TransportResponse[]) => Transport) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const answers: TransportResponse[] = [];
    const fetching = fetchTransport(nodeFetch);
    const recording: Transport = transport?.(answers) ?? {
      async send(request) {
        const response = await fetching.send(request);
        answers.push(response);
        return response;
      },
    };
    const client = createClient({ endpoint, writeKey: "wk_test", transport: recording });
    const statuses = () => answers.map((answer) => answer.status);
    /** Wait, in real time, until the stub has answered `count` requests in all. */
    async function answered(count: number): Promise<void> {
      for (let waited = 0; answers.length < count; waited += 10) {
        if (waited > 5000) throw new Error(`only ${String(answers.length)} answers came back`);
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
    }
    return { client, answers, statuses, answered, warning };
  }

  /** How many times the stub stored each event of a run, by its `n`. */
  async function storedTimes(run: string, count: number): Promise<number[]> {
    const response = await nodeFetch(`${endpoint}/debug/events`);
    const { events } = (await response.json()) as { events: StoredEvent[] };
    const stored = events.filter((event) => event.properties.run === run);
    return Array.from(
      { length: count },
      (_, n) => stored.filter((event) => event.properties.n === n).length,
    );
  }

  it("rides out an outage of two 500s and delivers each event once", async () => {
    await setFault({ status: 500, times: 2 });
    const { client, statuses, answered } = setup();
    const run = trackNotes(client, 3);

    await client.flush();
    await answered(1);
    await vi.advanceTimersByTimeAsync(2000); // first retry: 1 s plus jitter
    await answered(2);
    await vi.advanceTimersByTimeAsync(3000); // second retry: 2 s plus jitter
    await answered(3);

    expect(statuses()).toEqual([500, 500, 200]);
    expect(await storedTimes(run, 3)).toEqual([1, 1, 1]);
  });

  it("waits as long as Retry-After says after a 429", async () => {
    await setFault({ status: 429, times: 1, retry_after: 3 });
    const { client, statuses, answered } = setup();
    const run = trackNotes(client, 1);

    await client.flush();
    await answered(1);
    await vi.advanceTimersByTimeAsync(2999);
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    expect(statuses()).toEqual([429]);

    await vi.advanceTimersByTimeAsync(1);
    await answered(2);
    expect(statuses()).toEqual([429, 200]);
    expect(await storedTimes(run, 1)).toEqual([1]);
  });

  it("splits a batch after a 413", async () => {
    await setFault({ status: 413, times: 1 });
    const { client, statuses, answered } = setup();
    const run = trackNotes(client, 6);

    await client.flush();
    await answered(3);

    expect(statuses()).toEqual([413, 200, 200]);
    expect(await storedTimes(run, 6)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("stops sending after a 401 and keeps the events", async () => {
    await setFault({ status: 401 });
    const { client, statuses, answered, warning } = setup();
    trackNotes(client, 2);

    await client.flush();
    await answered(1);
    trackNotes(client, 2);
    await client.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await new Promise((resolve) => realSetTimeout(resolve, 100));

    expect(statuses()).toEqual([401]);
    expect(warning).toHaveBeenCalledOnce();
  });

  it("sends events again when the reply was lost after they were stored, and they're stored once", async () => {
    const { client, answers, answered } = setup((answers) => {
      const fetching = fetchTransport(nodeFetch);
      return {
        async send(request) {
          const response = await fetching.send(request);
          answers.push(response);
          // The stub stored the events, but the first reply never reaches the SDK.
          if (answers.length === 1) throw new TypeError("connection reset");
          return response;
        },
      };
    });
    const run = trackNotes(client, 2);

    await client.flush();
    await answered(1);
    await vi.advanceTimersByTimeAsync(2000);
    await answered(2);

    expect(answers.map((answer) => answer.body)).toEqual([
      { accepted: 2, duplicates: 0, rejected: [] },
      { accepted: 0, duplicates: 2, rejected: [] },
    ]);
    expect(await storedTimes(run, 2)).toEqual([1, 1]);
  });

  it("delivers events a page load couldn't send, from the next page load, once", async () => {
    vi.stubGlobal("localStorage", fakeStorage());
    try {
      // Page load 1: a bad write key, so it stops and keeps its events in storage.
      await setFault({ status: 401 });
      const { client: first, statuses } = setup();
      const run = trackNotes(first, 3);
      await first.flush();
      expect(statuses()).toEqual([401]);
      await vi.advanceTimersByTimeAsync(1000); // the next save, at most a second later
      vi.useRealTimers();

      // Page load 2: the collector is fine again; it takes over and sends them.
      await fetch(`${endpoint}/debug/fault`, { method: "DELETE" });
      const second = createClient({ endpoint, writeKey: "wk_test" });
      await second.flush();

      expect(await storedTimes(run, 3)).toEqual([1, 1, 1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("delivers what's queued when the page closes, with a keepalive request", async () => {
    const page = Object.assign(new EventTarget(), { innerWidth: 1280, innerHeight: 800 });
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    vi.stubGlobal("localStorage", fakeStorage());
    try {
      const requests: TransportRequest[] = [];
      const fetching = fetchTransport();
      const client = createClient({
        endpoint,
        writeKey: "wk_test",
        transport: {
          send(request) {
            requests.push(request);
            return fetching.send(request);
          },
        },
      });
      const run = trackNotes(client, 2);

      page.dispatchEvent(new Event("pagehide"));
      for (let waited = 0; (await storedTimes(run, 2)).includes(0); waited += 20) {
        if (waited > 3000) throw new Error("the keepalive request never arrived");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      expect(requests.map((request) => request.keepalive)).toEqual([true]);
      expect(await storedTimes(run, 2)).toEqual([1, 1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Track `count` note_saved events, tagged with a new run ID so the test can find them. */
function trackNotes(client: Client, count: number): string {
  const run = crypto.randomUUID();
  for (let n = 0; n < count; n++) client.track("note_saved", { run, n });
  return run;
}

/** Enough of fetch for fetchTransport, over node:http, whose timers fake timers leave alone. */
const nodeFetch: typeof fetch = (input, init) =>
  new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      {
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        agent: false,
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (typeof value === "string") headers.set(name, value);
          }
          resolve(
            new Response(Buffer.concat(chunks), { status: incoming.statusCode ?? 500, headers }),
          );
        });
      },
    );
    outgoing.on("error", reject);
    init?.signal?.addEventListener("abort", () => outgoing.destroy(init.signal?.reason as Error));
    outgoing.end(init?.body as string | undefined);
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
