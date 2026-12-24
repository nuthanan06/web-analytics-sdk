import { QueryClient } from "@tanstack/query-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient, init, type AnalyticsEvent } from "../src/index.js";
import { instrumentQueries } from "../src/tanstack-query.js";
import { memoryTransport } from "../src/testing.js";
import { expectMatchesSchema } from "./schema.js";

const config = { endpoint: "https://collector.test", writeKey: "wk_test" };
let clock = 0;
let queryClient: QueryClient;
const stops: (() => void)[] = [];

beforeEach(() => {
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  queryClient.clear();
  vi.restoreAllMocks();
});

/** Instrument the query client, sending to a fresh client. */
function instrument() {
  const transport = memoryTransport();
  const client = createClient({ ...config, transport });
  stops.push(instrumentQueries(queryClient, { client }));
  return {
    completed: async (): Promise<AnalyticsEvent[]> => {
      await client.flush();
      return transport.events.filter((event) => event.name === "query_completed");
    },
  };
}

/** A query function that takes `took` milliseconds and answers with `data`. */
const answers =
  <T>(data: T, took = 50) =>
  () => {
    clock += took;
    return Promise.resolve(data);
  };

describe("query_completed", () => {
  it("is sent once per fetch, with the query, status, duration and row count", async () => {
    const { completed } = instrument();

    const data = await queryClient.query({
      queryKey: ["delegates", { committee: "unsc" }],
      queryFn: answers([{ id: 1 }, { id: 2 }, { id: 3 }], 140),
    });

    expect(data).toHaveLength(3);
    const sent = await completed();
    expect(sent.map((event) => event.properties)).toEqual([
      { query: "delegates", status: "success", duration_ms: 140, row_count: 3 },
    ]);
    expectMatchesSchema(sent[0]);
  });

  it("sends query null when the key doesn't start with a string, and row_count null for non-arrays", async () => {
    const { completed } = instrument();
    await queryClient.query({ queryKey: [42, "x"], queryFn: answers({ total: 9 }) });
    expect((await completed()).map((event) => event.properties)).toEqual([
      { query: null, status: "success", duration_ms: 50, row_count: null },
    ]);
  });

  it("counts retries as one fetch, ending in an error", async () => {
    const { completed } = instrument();
    const queryFn = vi.fn(() => {
      clock += 100;
      return Promise.reject(new Error("503"));
    });

    await expect(queryClient.query({ queryKey: ["reports"], queryFn, retry: 2 })).rejects.toThrow(
      "503",
    );

    expect(queryFn).toHaveBeenCalledTimes(3);
    expect((await completed()).map((event) => event.properties)).toEqual([
      { query: "reports", status: "error", duration_ms: 300, row_count: null },
    ]);
  });

  it("counts retries as one fetch, ending in success", async () => {
    const { completed } = instrument();
    let calls = 0;
    await queryClient.query({
      queryKey: ["reports"],
      retry: 3,
      queryFn: () => {
        clock += 100;
        calls += 1;
        return calls < 3 ? Promise.reject(new Error("flaky")) : Promise.resolve(["r"]);
      },
    });
    expect((await completed()).map((event) => event.properties)).toEqual([
      { query: "reports", status: "success", duration_ms: 300, row_count: 1 },
    ]);
  });

  it("isn't sent for a cache hit", async () => {
    const { completed } = instrument();
    const options = { queryKey: ["delegates"], queryFn: answers([1]), staleTime: Infinity };
    await queryClient.query(options);
    await queryClient.query(options);
    expect(await completed()).toHaveLength(1);
  });

  it("isn't sent for one fetch shared by several callers", async () => {
    const { completed } = instrument();
    const options = { queryKey: ["delegates"], queryFn: answers([1]) };
    await Promise.all([queryClient.query(options), queryClient.query(options)]);
    expect(await completed()).toHaveLength(1);
  });

  it("isn't sent for setQueryData", async () => {
    const { completed } = instrument();
    queryClient.setQueryData(["delegates"], [1, 2]);
    queryClient.setQueryData(["delegates"], (old: number[] | undefined) => [...(old ?? []), 3]);
    expect(await completed()).toEqual([]);
  });

  it("is sent again for a refetch", async () => {
    const { completed } = instrument();
    const options = { queryKey: ["delegates"], queryFn: answers([1]) };
    await queryClient.query(options);
    await queryClient.refetchQueries({ queryKey: ["delegates"] });
    expect(await completed()).toHaveLength(2);
  });

  it("isn't sent for a cancelled fetch", async () => {
    const { completed } = instrument();
    const fetching = queryClient.query({
      queryKey: ["slow"],
      queryFn: () => new Promise<number[]>(() => undefined),
    });
    await queryClient.cancelQueries({ queryKey: ["slow"] });
    await expect(fetching).rejects.toThrow();
    // A later fetch of the same query starts its own clock.
    await queryClient.query({ queryKey: ["slow"], queryFn: answers([1], 20) });
    expect((await completed()).map((event) => event.properties.duration_ms)).toEqual([20]);
  });

  it("isn't sent for setQueryData while a fetch runs, and the fetch still counts", async () => {
    const { completed } = instrument();
    let answer: (data: number[]) => void = () => undefined;
    const fetching = queryClient.query({
      queryKey: ["delegates"],
      queryFn: () =>
        new Promise<number[]>((resolve) => {
          answer = resolve;
        }),
    });
    await Promise.resolve();
    queryClient.setQueryData(["delegates"], [9]);
    clock += 75;
    answer([1, 2]);
    await fetching;
    expect((await completed()).map((event) => event.properties)).toEqual([
      { query: "delegates", status: "success", duration_ms: 75, row_count: 2 },
    ]);
  });

  it("isn't sent for a fetch cancelled without revert", async () => {
    const { completed } = instrument();
    const fetching = queryClient.query({
      queryKey: ["slow"],
      queryFn: () => new Promise<number[]>(() => undefined),
    });
    await queryClient.cancelQueries({ queryKey: ["slow"] }, { revert: false });
    await expect(fetching).rejects.toThrow();
    expect(await completed()).toEqual([]);
  });

  it("stops with the function it returns", async () => {
    const { completed } = instrument();
    for (const stop of stops) stop();
    await queryClient.query({ queryKey: ["delegates"], queryFn: answers([1]) });
    expect(await completed()).toEqual([]);
  });

  // React Strict Mode runs effects, stops them and runs them again, so a fetch the page starts can
  // begin under one instrumentQueries() call and end under the next.
  it("is sent for a fetch that started before a restart, with its whole duration", async () => {
    const transport = memoryTransport();
    const client = createClient({ ...config, transport });
    const stopFirst = instrumentQueries(queryClient, { client });
    let finish: (rows: number[]) => void = () => undefined;
    const fetching = queryClient.query({
      queryKey: ["delegates"],
      queryFn: () => new Promise<number[]>((resolve) => (finish = resolve)),
    });
    clock += 30;
    stopFirst();
    stops.push(instrumentQueries(queryClient, { client }));

    clock += 70;
    finish([1, 2, 3]);
    await fetching;

    await client.flush();
    expect(transport.events.map((event) => event.properties)).toEqual([
      { query: "delegates", status: "success", duration_ms: 100, row_count: 3 },
    ]);
  });

  it("isn't sent for a fetch no call saw start", async () => {
    let finish: (rows: number[]) => void = () => undefined;
    const fetching = queryClient.query({
      queryKey: ["delegates"],
      queryFn: () => new Promise<number[]>((resolve) => (finish = resolve)),
    });
    const { completed } = instrument();
    finish([1]);
    await fetching;
    expect(await completed()).toEqual([]);
  });

  it("doesn't take the start of an earlier fetch for a later one no call saw start", async () => {
    const stopFirst = instrumentQueries(queryClient, { client: { track: () => undefined } });
    await queryClient.query({ queryKey: ["delegates"], queryFn: answers([1]) });
    stopFirst();
    let finish: (rows: number[]) => void = () => undefined;
    const refetching = queryClient.query({
      queryKey: ["delegates"],
      queryFn: () => new Promise<number[]>((resolve) => (finish = resolve)),
      staleTime: 0,
    });
    const { completed } = instrument();
    finish([1, 2]);
    await refetching;
    expect(await completed()).toEqual([]);
  });

  it("sends with the client init() set up when none is given", async () => {
    const transport = memoryTransport();
    const client = init({ ...config, transport });
    stops.push(instrumentQueries(queryClient));
    await queryClient.query({ queryKey: ["delegates"], queryFn: answers([1]) });
    await client.flush();
    expect(transport.events.map((event) => event.name)).toContain("query_completed");
  });

  it("never breaks the app's queries when sending fails", async () => {
    const client = {
      track: () => {
        throw new Error("broken client");
      },
    };
    stops.push(instrumentQueries(queryClient, { client }));
    await expect(
      queryClient.query({ queryKey: ["delegates"], queryFn: answers([1, 2]) }),
    ).resolves.toEqual([1, 2]);
  });
});

describe("the web-analytics-sdk/tanstack-query entry point", () => {
  it("exports instrumentQueries", async () => {
    const entry = await import("web-analytics-sdk/tanstack-query");
    expect(entry.instrumentQueries).toBe(instrumentQueries);
  });
});
