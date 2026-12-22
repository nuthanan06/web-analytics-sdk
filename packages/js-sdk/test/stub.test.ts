/// <reference types="node" />
// End to end: the SDK's real fetch transport against the real stub collector.
// Needs uv (https://docs.astral.sh/uv/), which installs the stub's Python and dependencies itself.

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createClient,
  fetchTransport,
  init,
  SDK_VERSION,
  track,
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
  it('track("hello") reaches the stub, which rejects the name for having no underscore', async () => {
    const responses: unknown[] = [];
    const fetching = fetchTransport();
    const recording: Transport = {
      async send(request) {
        const response = await fetching.send(request);
        responses.push(response);
        return response;
      },
    };

    await createClient({ endpoint, writeKey: "wk_test", transport: recording }).track("hello");

    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ status: 200 });
    const body = (responses[0] as { body: BatchResponse }).body;
    expect(body.accepted).toBe(0);
    expect(body.rejected).toHaveLength(1);
    expect(body.rejected[0]?.reason).toBe("bad_envelope");
    expect(body.rejected[0]?.detail).toContain("name");
  });

  it("init() then track() stores the event at the stub", async () => {
    init({ endpoint, writeKey: "wk_test" });
    await track("hello_sent", { greeting: "hi", count: 1 });

    const stored = await storedEvents();
    const event = stored.find((e) => e.name === "hello_sent");
    expect(event).toMatchObject({
      name: "hello_sent",
      source: "client",
      schema_version: 1,
      context: { sdk_version: SDK_VERSION },
      properties: { greeting: "hi", count: 1 },
    });
    expect(event?.received_at).toEqual(expect.any(String));
  });
});

async function storedEvents(): Promise<{ name: string; received_at?: string }[]> {
  const response = await fetch(`${endpoint}/debug/events`);
  const body = (await response.json()) as { events: { name: string; received_at?: string }[] };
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
