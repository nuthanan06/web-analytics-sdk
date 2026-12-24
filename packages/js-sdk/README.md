# web-analytics-sdk (browser)

Sends product events from the browser to your own collector. It sends page views, failed requests, errors and rage clicks by itself, queues events, sends them in batches, retries when the collector is struggling, sends what's left as the page closes and saves anything still unsent for the next page load. It never throws into your app, never changes what your own code gets back, and never sends an email.

## Install

The package isn't on npm. It ships TypeScript source, so add it from a checkout of this repo, as [`examples/web`](../../examples/README.md) does:

```json
"dependencies": { "web-analytics-sdk": "file:../web-analytics-sdk/packages/js-sdk" }
```

The source imports its own files as `./name.js`, TypeScript's ESM style. Vite and Vitest resolve that by themselves. Webpack (including `next build --webpack`) needs `resolve.extensionAlias = { ".js": [".ts", ".tsx", ".js"] }` and `transpilePackages: ["web-analytics-sdk"]` in Next.js; see `examples/web/next.config.ts`. Turbopack can't map these yet.

## Use

```ts
import { flush, identify, init, reset, track } from "web-analytics-sdk";

init({
  endpoint: "https://collector.example.com",
  writeKey: "wk_...",
  appVersion: "1.4.2", // optional, sent as context.app_version
});

// Once you know who's signed in. Pass your app's own user ID, never an email.
identify(user.id, { role: "admin" });

track("csv_exported", { row_count: 42, format: "csv" });
track("delegate_assigned", { committee: "unsc" }, { target: { type: "delegate", id: delegate.id } });

// On sign-out.
reset();

// To send what's queued now, e.g. before a test checks the collector.
await flush();
```

## Configuration

The endpoint and write key usually come from environment variables. A browser bundle can't read those itself, so pass them to `init()`:

```ts
// Next.js
init({
  endpoint: process.env.NEXT_PUBLIC_ANALYTICS_ENDPOINT!,
  writeKey: process.env.NEXT_PUBLIC_ANALYTICS_WRITE_KEY!,
});

// Vite
init({
  endpoint: import.meta.env.VITE_ANALYTICS_ENDPOINT,
  writeKey: import.meta.env.VITE_ANALYTICS_WRITE_KEY,
});
```

The write key ends up in the bundle, which is fine: it can only add events, never read them.

**In React, call `init()` before the page's effects run.** React runs a child's effects before its parent's, so `init()` in an effect of a provider that wraps the page runs after the page has made its first requests: opening or refreshing a page directly would miss their `api_request_failed` and `query_completed`. Call it from a component placed before the page instead:

```tsx
function AnalyticsSetup({ queryClient }: { queryClient: QueryClient }) {
  useEffect(() => {
    init({ endpoint: "...", writeKey: "..." });
    return instrumentQueries(queryClient);
  }, [queryClient]);
  return null;
}

<QueryClientProvider client={queryClient}>
  <AnalyticsSetup queryClient={queryClient} />
  {children}
</QueryClientProvider>;
```

`examples/web/app/providers.tsx` does this in a Next.js app.

**Without a collector, the app still runs.** If the endpoint or write key is missing or unusable, `init()` logs one warning naming every problem and returns a client that does nothing, so a laptop without a `.env` file works normally and every call stays safe. The warning appears once per page, even if `init()` runs again. These turn analytics off:

- a missing endpoint or write key, including an empty string or the text `"undefined"` from an unset variable in a template string
- an endpoint that isn't an http(s) URL, or that has a query string or fragment (`/v1/batch` is added to it)
- a write key with spaces or line breaks, which a header can't carry (a copied key often ends in a newline)

A `debug` that isn't `true` or `false`, or an `appVersion` outside 1 to 64 characters, only warns and is ignored.

## Automatic events

With `autocapture` on, the SDK sends some events without any code in the app. It's on by default for `init()` and off for `createClient()`; pass `autocapture: false` to `init()` to turn it off. Nothing runs outside a browser, so server rendering is safe.

Calling `init()` again (React Strict Mode runs effects twice) stops the old client's automatic events before starting the new one's. `client.stopAutocapture()` stops them on any client.

### `page_viewed`

One per navigation:

| Property | Value |
| --- | --- |
| `navigation_type` | `"first_load"` for the page load, `"client_route"` for a route change in a single-page app |
| `referrer_page` | The previous path in the app, or `null` on the first load. `null` too if it holds an email (`%40` counts as `@`) |
| `load_ms` | The page load's duration from navigation timing, on the first load only; otherwise `null` |

- **The first load** is sent once the page has loaded, so `load_ms` is known. If the route changes before then, it's sent right away, with the page that loaded, before the route's own event; its `load_ms` is then `null`.
- **Route changes** are found by wrapping `history.pushState` and `history.replaceState` and listening to `popstate`, which covers Next.js, React Router and other routers. Only a change of pathname counts: a new query string or hash doesn't. The wrappers return exactly what the browser returns.
- **One first load per page load**, even when `init()` runs twice.

### `api_request_failed` and `api_request_slow`

For the app's own `fetch` calls: `api_request_failed` when the answer is 400 or more or no answer comes (a network error), `api_request_slow` when a successful request takes over 2 seconds. A failed request is never also reported as slow.

| Property | Value |
| --- | --- |
| `endpoint` | The URL's path only, with numbers, UUIDs and anything holding an email replaced by `:id`: `/api/delegates/42` becomes `/api/delegates/:id`. No host, query string or fragment |
| `method` | `GET`, `POST` and so on |
| `status_code` | The answer's status, or `null` after a network error |
| `duration_ms` | Time until the answer's headers arrived |

The app gets back the very promise `fetch` returned, so its own code sees no difference. Requests the app aborts aren't reported, and neither are the SDK's own.

### `js_error`

For uncaught errors and unhandled promise rejections:

| Property | Value |
| --- | --- |
| `message` | The error's message, up to 1,024 characters, with any email replaced by `[email]` |
| `source` | The script's path (no host or query string), or `null` for a rejection or an unknown script |
| `line` | The line number, or `null` |

Each distinct error (same message, source and line) is sent once per page load, and at most 20 per page load, so an error thrown in a loop can't flood the queue. The SDK only listens: the browser still logs the error and the app's own handlers still run.

### `rage_click`

Three or more clicks within a second on something clickable (a button, link, form control, label, `summary` or element with `data-analytics`), or four or more on anything else, since three clicks there usually just select a paragraph. It's usually something that looks clickable but doesn't respond. It's sent once the burst is over: a second after its last click, or as soon as the page is hidden. Clicks on a label count as clicks on its control.

| Property | Value |
| --- | --- |
| `click_count` | How many clicks the burst had |
| `element` | The tag plus `data-analytics` if set, otherwise the id: `button[data-analytics="export_csv"]`, `button#save`, or just `div`. Never the element's text |

A click inside a button or link counts for that button or link. Text inputs, text areas and editable text are ignored, since clicking several times there is normal. Add `data-analytics="..."` to an element to give it a stable name in these events.

## TanStack Query

To send `query_completed` for every fetch your [TanStack Query](https://tanstack.com/query) client makes:

```ts
import { QueryClient } from "@tanstack/react-query";
import { instrumentQueries } from "web-analytics-sdk/tanstack-query";

const queryClient = new QueryClient();
const stop = instrumentQueries(queryClient); // sends with the client init() set up
```

Pass `{ client }` as a second argument to send with a client from `createClient()` instead. `@tanstack/query-core` v5 is an optional peer dependency: apps without TanStack Query don't need it, and the main entry point never loads this code.

| Property | Value |
| --- | --- |
| `query` | The first part of the query key, if it's a string (`["delegates", { page: 2 }]` gives `"delegates"`); otherwise `null` |
| `status` | `"success"` or `"error"` |
| `duration_ms` | From the start of the fetch to its end, retries included |
| `row_count` | The data's length if it's an array; otherwise `null` |

One event per fetch: retries count as part of the same fetch, and callers sharing a fetch get one event. Nothing is sent for answers from the cache, for `setQueryData()`, or for cancelled fetches.

## Identity, targets and sessions

- **`identify(userId, traits)`** puts the user ID on every later event, and the traits in `context.traits`. The only allowed trait is `role`; others are dropped. An email, an empty ID or one over 128 characters is ignored with a warning. Identifying the same user again without traits keeps their traits.
- **`target`** says what the event acted on: a type like `delegate` (snake_case, up to 64 characters) and that thing's ID (1 to 128 characters), never its name or email. A target that breaks those rules is left out and the event is still sent, with one warning per client.
- **`reset()`** sends what's queued, without waiting for it, then forgets the user and their traits and starts a new session. Events tracked before it keep the user they had.
- **Sessions** are automatic. Every event carries a `session_id` for the current visit, kept in `sessionStorage`, so a refresh keeps it and each tab has its own. After 30 minutes without an event, the next one starts a new session.

## Batching

`track()` doesn't send straight away. It checks and builds the event, then queues it:

- **As soon as 20 events are waiting**, they're sent together. Fewer are sent **5 seconds after the first of them** was tracked. Nothing runs while the queue is empty.
- **One batch at a time, from the front.** Events stay queued until the collector has handled them, so a batch waits until the one before it is done.
- **Each request stays within the collector's limits**: 100 events and 500 KB (512,000 bytes of body in UTF-8). A bigger batch is split; 20 events of 32 KB go as 15 and 5.
- **Each event keeps what it had when you tracked it**: user, traits, session and `timestamp`. The batch's `sent_at` is set when it's sent.
- **`flush()`** sends everything queued now. Its promise resolves once every one of those events has been tried once; it doesn't wait for retries. It never rejects, and makes no request when nothing is queued.
- **At most 1,000 events are kept.** Past that, the oldest is dropped, with one warning, and the next batches report how many in `events_dropped` until one gets a 200.

## Saving unsent events

The queue is copied to `localStorage`, so events the page couldn't send are sent by the next page load:

- **Saved as it changes, at most once a second**, the batch being sent included. Events stay saved until the collector answers 200.
- **Each page load has its own key**, so tabs never overwrite each other. The key also names the endpoint and write key: events are only ever taken over by a client sending to the same collector with the same key.
- **On start, the client takes over what earlier page loads left** and sends it straight away. An event may be sent twice (say, the reply to its first send was lost), which is safe: it keeps its `event_id`, and the collector stores it once.
- **Storage is only a backup.** If `localStorage` is missing, blocked, full or holds something unreadable, the SDK carries on in memory and never throws; a full storage warns once.

## When the page closes

On `pagehide`, and whenever the page becomes hidden (mobile browsers often discard hidden pages without a `pagehide`), the SDK:

1. **Saves the queue at once**, without waiting for the next once-a-second save.
2. **Sends what fits in one request with `fetch` `keepalive: true`**, so the request outlives the page: the oldest events first, in a body under 60 KB, since browsers cap keepalive bodies at 64 KB.

Those events stay saved until the collector answers 200. If the page is gone before the answer, or the answer isn't a 200, the next page load sends them again; the collector stores each `event_id` once. A queue stopped by a 401 sends nothing.

## When the collector is struggling

What happens depends on the answer, following the status table in [`schema/README.md`](../../schema/README.md#sending-a-batch):

| Answer | What the SDK does |
| --- | --- |
| 200 | Removes the batch. In debug mode, logs each rejected event. |
| 400, or any status not listed here | Drops the batch: resending can't fix it. |
| 401 | Stops sending until the next page load, and keeps the events. |
| 413 | Splits the batch in half and sends each half. A single event that gets a 413 is dropped. |
| 429 | Sends it again after `Retry-After` seconds, or with the backoff below if there's none. |
| 5xx, a network error, or no answer within 10 seconds | Sends it again after 1, 2, 4, 8 and 16 seconds, plus up to a second of jitter. If it still fails, it stops sending until the next page load and keeps the events. |

Resending is safe: an event keeps its `event_id`, and the collector stores each one once. Each kind of problem warns once per client, e.g. `the collector answered 500, so the batch will be sent again.`, so a collector that's down doesn't flood the console.

## Rules for events

- **Event names** are `object_action` in the past tense, in snake_case, with at least one underscore, up to 64 characters: `csv_exported`, not `export` or `CsvExported`.
- **Properties** are flat: snake_case keys, and values that are strings (up to 1024 characters), finite numbers, booleans or `null`, at most 64 per event. Keys set to `undefined` are left out.
- **An event the collector would reject isn't sent.** A bad name or property drops the event with a warning naming the problem, e.g. `track() was dropped: properties.tags must be a string, number, boolean or null; nested objects and arrays aren't allowed.` Each problem warns once per client.
- **Emails are removed before sending.** No event should carry one. If a property's value contains an email, that property is left out; if the page path does (including `%40` for `@`), `page` is sent as `null`; if `traits.role` does, the role is left out. The rest of the event is still sent, and the first time each field has an email, the SDK warns, naming the field but never the email. Key names and phone numbers aren't checked, matching the collector.
- **An event over 32 KB isn't sent.** The collector rejects an event over 32,768 bytes of compact JSON in UTF-8 (so `é` counts as 2 bytes and an emoji as 4). The SDK measures the same way, after removing emails, and drops a bigger event with a warning giving its size, once per event name per client.
- **Half an emoji becomes `�`.** Cutting a string to a length (`note.slice(0, 1024)`) can split an emoji, and the collector would reject the whole batch over it. In any string you pass (a property, the user ID, the role, a target, `appVersion`), half an emoji is replaced with `�`; whole emoji are left alone.
- **`track()` never throws.** Analytics must not break the app. It returns nothing; to wait until the event has been sent, `await flush()`.
- **A config that can't work doesn't throw either.** See [Configuration](#configuration).
- **Failed sends warn in the console**, once per kind of problem per client. See [When the collector is struggling](#when-the-collector-is-struggling).

## Debugging

The collector can accept a batch but reject single events in it, for example one that isn't in its tracking plan. Those are silent by default. Pass `debug: true` to log each one with its reason:

```ts
init({ endpoint, writeKey, debug: true });

track("csv_exportd"); // a typo: the tracking plan has csv_exported
// [web-analytics-sdk] the collector rejected csv_exportd: unknown_event (csv_exportd is not in the tracking plan)
```

## More than one client

`init()` and `track()` use one default client. To manage clients yourself, for example one per collector, use `createClient`:

```ts
import { createClient } from "web-analytics-sdk";

const analytics = createClient({ endpoint, writeKey });
analytics.track("csv_exported");
await analytics.flush();
```

## Testing your app

Pass `memoryTransport()` and nothing goes over the network. It records every batch and answers like a collector that accepts everything:

```ts
import { createClient } from "web-analytics-sdk";
import { memoryTransport } from "web-analytics-sdk/testing";

const transport = memoryTransport();
const analytics = createClient({ endpoint: "https://collector.test", writeKey: "wk_test", transport });

analytics.track("csv_exported", { row_count: 42 });
await analytics.flush();
expect(transport.events[0]?.name).toBe("csv_exported");
```

To test failure handling, pass a function that answers differently: `memoryTransport(() => ({ status: 500, body: null }))`.

The SDK's own tests also run against the real stub collector (`test/stub.test.ts`), which needs [uv](https://docs.astral.sh/uv/).
