import { defineConfig, devices } from "@playwright/test";

// Ports of their own, so a dev setup on the default ports can keep running.
export const STUB = "http://127.0.0.1:8797";
const API = "http://127.0.0.1:8110";
const WEB = "http://127.0.0.1:3100";
const analytics = { endpoint: STUB, writeKey: "wk_test" };

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: WEB, trace: "retain-on-failure", ...devices["Desktop Chrome"] },
  webServer: [
    {
      command: "uv run --locked --quiet python -m stub_collector",
      cwd: "../../stub-collector",
      url: `${STUB}/healthz`,
      env: { STUB_PORT: "8797", STUB_WRITE_KEYS: analytics.writeKey },
      timeout: 120_000,
    },
    {
      command: "uv run --locked --quiet uvicorn example_api.main:app --port 8110",
      cwd: "../api",
      url: `${API}/docs`,
      env: { ANALYTICS_ENDPOINT: analytics.endpoint, ANALYTICS_WRITE_KEY: analytics.writeKey },
      timeout: 120_000,
    },
    {
      command: "npm run build && npm run start -- -p 3100",
      url: WEB,
      env: {
        NEXT_PUBLIC_ANALYTICS_ENDPOINT: analytics.endpoint,
        NEXT_PUBLIC_ANALYTICS_WRITE_KEY: analytics.writeKey,
        API_URL: API,
      },
      timeout: 240_000,
    },
  ],
});
