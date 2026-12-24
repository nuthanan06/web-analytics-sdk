// Clicks through the example app and checks what both SDKs sent to the stub collector: the right
// events, users and sessions.
import { expect, test, type APIRequestContext } from "@playwright/test";
import { STUB } from "../playwright.config";

interface StoredEvent {
  name: string;
  source: "client" | "server";
  user_id: string | null;
  session_id: string | null;
  page: string | null;
  target_type: string | null;
  target_id: string | null;
  properties: Record<string, string | number | boolean | null>;
}

async function storedEvents(request: APIRequestContext): Promise<StoredEvent[]> {
  const body = (await (await request.get(`${STUB}/debug/events`)).json()) as
    StoredEvent[] | { events: StoredEvent[] };
  return Array.isArray(body) ? body : body.events;
}

test("both SDKs send the right events, users and sessions", async ({ page, request }) => {
  await request.delete(`${STUB}/debug/events`);

  // Signed out: the home page, then a client-side route change to sign-in.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Example app" })).toBeVisible();
  await page.waitForLoadState("load");
  await page.getByRole("link", { name: "Sign in" }).click();

  // Sign in as ada; the app calls identify("u_ada") and routes to /delegates.
  await page.getByLabel("Username").fill("ada");
  await page.getByLabel("Password").fill("demo");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Canada (UNSC)")).toBeVisible();

  await page.getByRole("button", { name: "Export CSV" }).click();
  await expect(page.getByRole("status")).toHaveText("Exported 3 rows.");

  await page.getByRole("link", { name: "Reports" }).click();
  await page.getByRole("button", { name: "Load report 42" }).click();
  await expect(page.getByRole("status")).toHaveText("The report failed (500).");

  // Hiding the page makes the browser SDK send what's queued; the server sends within 5 seconds.
  await page.close({ runBeforeUnload: true });
  const expected = [
    "api_request_failed",
    "csv_export_clicked",
    "csv_exported",
    "login_succeeded",
    "query_completed",
    "report_generation_failed",
  ];
  await expect
    .poll(async () => new Set((await storedEvents(request)).map((e) => e.name)), {
      timeout: 20_000,
    })
    .toEqual(new Set([...expected, "page_viewed"]));
  const events = await storedEvents(request);
  const browser = events.filter((e) => e.source === "client");
  const server = events.filter((e) => e.source === "server");

  // One browser session for the whole visit; server events have none.
  expect(new Set(browser.map((e) => e.session_id)).size).toBe(1);
  expect(browser[0]?.session_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(server.every((e) => e.session_id === null && e.page === null)).toBe(true);

  // One page view per navigation, each with the user known at the time.
  const views = browser.filter((e) => e.name === "page_viewed");
  expect(
    views.map((e) => [e.page, e.properties.navigation_type, e.properties.referrer_page, e.user_id]),
  ).toEqual([
    ["/", "first_load", null, null],
    ["/login", "client_route", "/", null],
    ["/delegates", "client_route", "/login", "u_ada"],
    ["/reports", "client_route", "/delegates", "u_ada"],
  ]);
  expect(typeof views[0]?.properties.load_ms).toBe("number");

  const one = (name: string) => {
    const matching = events.filter((e) => e.name === name);
    expect(matching, name).toHaveLength(1);
    return matching[0] as StoredEvent;
  };

  // Browser events after sign-in carry ada's ID, like the server's.
  expect(one("query_completed")).toMatchObject({
    user_id: "u_ada",
    page: "/delegates",
    properties: { query: "delegates", status: "success", row_count: 3 },
  });
  expect(one("csv_export_clicked")).toMatchObject({
    user_id: "u_ada",
    page: "/delegates",
    properties: { row_count: 3 },
  });
  expect(one("api_request_failed")).toMatchObject({
    user_id: "u_ada",
    page: "/reports",
    properties: { endpoint: "/api/reports/:id", method: "GET", status_code: 500 },
  });

  expect(one("login_succeeded")).toMatchObject({ source: "server", user_id: "u_ada" });
  expect(one("csv_exported")).toMatchObject({
    source: "server",
    user_id: "u_ada",
    properties: { row_count: 3 },
  });
  expect(one("report_generation_failed")).toMatchObject({
    source: "server",
    user_id: "u_ada",
    target_type: "report",
    target_id: "42",
  });

  // Nothing else: no errors, rage clicks or slow requests in a normal visit.
  expect(events).toHaveLength(views.length + expected.length);
});

// React runs a child's effects before its parent's, so if the SDK starts in an effect of a
// component wrapping the page, a page opened directly makes its first request before init().
test.describe("a page opened directly reports its first request", () => {
  test("signed out: the 401 and the failed query", async ({ page, request }) => {
    await request.delete(`${STUB}/debug/events`);

    await page.goto("/delegates");
    await expect(page.getByText("Sign in to see delegates.")).toBeVisible();
    await page.close({ runBeforeUnload: true });

    await expect
      .poll(async () => (await storedEvents(request)).map((e) => e.name).sort(), {
        timeout: 20_000,
      })
      .toEqual(["api_request_failed", "page_viewed", "query_completed"]);
    const events = await storedEvents(request);
    expect(events.find((e) => e.name === "page_viewed")?.properties).toMatchObject({
      navigation_type: "first_load",
    });
    expect(events.find((e) => e.name === "api_request_failed")).toMatchObject({
      user_id: null,
      page: "/delegates",
      properties: { endpoint: "/api/delegates", status_code: 401 },
    });
    expect(events.find((e) => e.name === "query_completed")).toMatchObject({
      user_id: null,
      page: "/delegates",
      properties: { query: "delegates", status: "error" },
    });
  });

  test("signed in: the query after a refresh", async ({ page, request }) => {
    await request.delete(`${STUB}/debug/events`);

    await page.goto("/login");
    await page.getByLabel("Username").fill("ada");
    await page.getByLabel("Password").fill("demo");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Canada (UNSC)")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Canada (UNSC)")).toBeVisible();
    await page.close({ runBeforeUnload: true });

    // One query after signing in, and one after the refresh.
    const queries = async () =>
      (await storedEvents(request)).filter((e) => e.name === "query_completed");
    await expect.poll(async () => (await queries()).length, { timeout: 20_000 }).toBe(2);
    expect((await queries()).map((e) => [e.user_id, e.page, e.properties.status])).toEqual([
      ["u_ada", "/delegates", "success"],
      ["u_ada", "/delegates", "success"],
    ]);
    const refreshed = (await storedEvents(request)).filter(
      (e) => e.name === "page_viewed" && e.properties.navigation_type === "first_load",
    );
    expect(refreshed.map((e) => [e.page, e.user_id])).toEqual([
      ["/login", null],
      ["/delegates", "u_ada"],
    ]);
  });
});
