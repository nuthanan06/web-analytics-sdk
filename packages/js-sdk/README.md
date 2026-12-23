# web-analytics-sdk (browser)

Sends product events from the browser to your own collector. It queues events and sends them in batches; retries and automatic events come in later versions.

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

**Without a collector, the app still runs.** If the endpoint or write key is missing or unusable, `init()` logs one warning naming every problem and returns a client that does nothing, so a laptop without a `.env` file works normally and every call stays safe. The warning appears once per page, even if `init()` runs again. These turn analytics off:

- a missing endpoint or write key, including an empty string or the text `"undefined"` from an unset variable in a template string
- an endpoint that isn't an http(s) URL, or that has a query string or fragment (`/v1/batch` is added to it)
- a write key with spaces or line breaks, which a header can't carry (a copied key often ends in a newline)

A `debug` that isn't `true` or `false`, or an `appVersion` outside 1 to 64 characters, only warns and is ignored.

## Identity, targets and sessions

- **`identify(userId, traits)`** puts the user ID on every later event, and the traits in `context.traits`. The only allowed trait is `role`; others are dropped. An email, an empty ID or one over 128 characters is ignored with a warning. Identifying the same user again without traits keeps their traits.
- **`target`** says what the event acted on: a type like `delegate` (snake_case, up to 64 characters) and that thing's ID (1 to 128 characters), never its name or email. A target that breaks those rules is left out and the event is still sent, with one warning per client.
- **`reset()`** sends what's queued, without waiting for it, then forgets the user and their traits and starts a new session. Events tracked before it keep the user they had.
- **Sessions** are automatic. Every event carries a `session_id` for the current visit, kept in `sessionStorage`, so a refresh keeps it and each tab has its own. After 30 minutes without an event, the next one starts a new session.

## Batching

`track()` doesn't send straight away. It checks and builds the event, then queues it:

- **As soon as 20 events are waiting**, they're sent together. Fewer are sent **5 seconds after the first of them** was tracked. Nothing runs while the queue is empty.
- **One batch at a time, in order.** A batch waits until the one before it has been sent or has failed.
- **Each request stays within the collector's limits**: 100 events and 500 KB (512,000 bytes of body in UTF-8). A bigger batch is split; 20 events of 32 KB go as 15 and 5.
- **Each event keeps what it had when you tracked it**: user, traits, session and `timestamp`. The batch's `sent_at` is set when it's sent.
- **`flush()`** sends everything queued now. Its promise resolves once those events, and any batch already being sent, are sent or dropped. It never rejects, and makes no request when nothing is queued.

There are no retries yet, and nothing is saved: events still queued when the page closes are lost. Both come in a later version.

## Rules for events

- **Event names** are `object_action` in the past tense, in snake_case, with at least one underscore, up to 64 characters: `csv_exported`, not `export` or `CsvExported`.
- **Properties** are flat: snake_case keys, and values that are strings (up to 1024 characters), finite numbers, booleans or `null`, at most 64 per event. Keys set to `undefined` are left out.
- **An event the collector would reject isn't sent.** A bad name or property drops the event with a warning naming the problem, e.g. `track() was dropped: properties.tags must be a string, number, boolean or null; nested objects and arrays aren't allowed.` Each problem warns once per client.
- **Emails are removed before sending.** No event should carry one. If a property's value contains an email, that property is left out; if the page path does (including `%40` for `@`), `page` is sent as `null`; if `traits.role` does, the role is left out. The rest of the event is still sent, and the first time each field has an email, the SDK warns, naming the field but never the email. Key names and phone numbers aren't checked, matching the collector.
- **An event over 32 KB isn't sent.** The collector rejects an event over 32,768 bytes of compact JSON in UTF-8 (so `é` counts as 2 bytes and an emoji as 4). The SDK measures the same way, after removing emails, and drops a bigger event with a warning giving its size, once per event name per client.
- **Half an emoji becomes `�`.** Cutting a string to a length (`note.slice(0, 1024)`) can split an emoji, and the collector would reject the whole batch over it. In any string you pass (a property, the user ID, the role, a target, `appVersion`), half an emoji is replaced with `�`; whole emoji are left alone.
- **`track()` never throws.** Analytics must not break the app. It returns nothing; to wait until the event has been sent, `await flush()`.
- **A config that can't work doesn't throw either.** See [Configuration](#configuration).
- **Failed sends warn in the console.** If the collector answers anything but 200, or can't be reached, the batch is dropped (retries come later), the next batch is still sent, and the SDK logs a warning such as `the collector answered 500, so a batch of 20 events was dropped.` Each status, and network errors, warn once per client, so a collector that's down doesn't flood the console.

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
