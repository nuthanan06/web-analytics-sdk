# Example app

A small Next.js app (`web/`) with a FastAPI backend (`api/`), both sending to the stub collector: the browser SDK for what happens in the page, the Python SDK for outcomes only the server knows.

| Where | What you do | Events |
| --- | --- | --- |
| Any page | Load it, or move between pages | `page_viewed` (browser) |
| `/login` | Sign in as `ada` or `grace`, password `demo` | `login_succeeded` or `login_failed` (server); later browser events carry the user ID |
| `/delegates` | The list loads with TanStack Query | `query_completed` (browser) |
| `/delegates` | Click **Export CSV** | `csv_export_clicked` (browser), `csv_exported` (server) |
| `/reports` | Click **Load report 42**: it always fails | `api_request_failed` with `endpoint: /api/reports/:id` (browser), `report_generation_failed` with target `report:42` (server) |
| Any page | Click **Sign out** | Nothing by itself: `reset()` sends what's queued, then later browser events have no user and a new session |

`init()` runs in `AnalyticsSetup`, a component placed before the page in `app/providers.tsx`, so it runs before the page's own effects. Opening or refreshing `/delegates` directly still sends its `query_completed` (and `api_request_failed` when signed out).

The browser and the server agree on the user: the app passes the same user ID to `identify()` and to the backend, which passes it to `track(user_id=...)`. Server events have `session_id: null`, as the schema says.

## Run it

Needs Node 22+ and [uv](https://docs.astral.sh/uv/). From the repo root, in three terminals:

```sh
# 1. The stub collector, on :8787
cd stub-collector && uv run python -m stub_collector

# 2. The API, on :8100
cd examples/api && cp .env.example .env
uv run --env-file .env uvicorn example_api.main:app --port 8100

# 3. The app, on :3000
npm ci                                   # the repo root: the SDK's own dependencies
cd examples/web && cp .env.example .env.local && npm install
npm run dev
```

Open http://localhost:3000, click around, and watch the events arrive at http://127.0.0.1:8787/debug/events. The browser SDK sends a batch every 5 seconds, or at once when you switch tabs; the server one every 5 seconds.

## Test it

`examples/web/e2e/app.spec.ts` clicks through the app and checks every event both SDKs sent, with the right users and sessions. It also opens `/delegates` directly, signed out and after a refresh, to check the SDK starts before the page's first request. Playwright starts the stub, the API and a production build of the app itself, on ports of their own (8797, 8110 and 3100), so a dev setup can keep running:

```sh
npm ci                                    # the repo root
cd examples/web && npm ci && npx playwright install chromium
npx playwright test
```

CI runs it in the `examples` job.

## Settings

| File | Setting | Used by |
| --- | --- | --- |
| `web/.env.local` | `NEXT_PUBLIC_ANALYTICS_ENDPOINT`, `NEXT_PUBLIC_ANALYTICS_WRITE_KEY` | the browser SDK, in `app/providers.tsx` |
| `web/.env.local` | `API_URL` | Next.js, which proxies `/api/*` there, so the browser needs no CORS for the API. Read at build time |
| `api/.env` | `ANALYTICS_ENDPOINT`, `ANALYTICS_WRITE_KEY` | the Python SDK's `Analytics()` |

## Notes

- The app runs Next.js with webpack (`--webpack`). The SDK is used from source, whose files import each other as `./name.js` (TypeScript's ESM style), and `next.config.ts` maps those to `.ts` for webpack. Turbopack can't do that mapping yet.
- Sign-in is a demo: the API trusts a `Bearer <user_id>` header. The analytics calls are what a real app would make.
