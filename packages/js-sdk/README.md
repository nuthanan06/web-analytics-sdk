# web-analytics-sdk (browser)

Sends product events from the browser to your own collector. So far it sends each event as soon as you track it; batching, retries, identity and automatic events come in later versions.

```ts
import { init, track } from "web-analytics-sdk";

init({ endpoint: "https://collector.example.com", writeKey: "wk_..." });

track("csv_exported", { row_count: 42, format: "csv" });
```

- **Event names** are `object_action` in the past tense, in snake_case, with at least one underscore: `csv_exported`, not `export` or `CsvExported`. The collector rejects other names.
- **Properties** are flat: strings, numbers, booleans or `null`, at most 64 per event.
- **`track()` never throws or rejects.** Analytics must not break the app. It returns a promise that resolves once the event has been sent, or has failed to send.
- **A bad config doesn't throw either.** A missing write key or an endpoint that isn't an http(s) URL logs one warning and turns tracking off.
- **Failed sends warn in the console.** If the collector answers anything but 200, or can't be reached, the event is dropped (retries come later) and the SDK logs a warning. Each status, and network errors, warn once per client, so a collector that's down doesn't flood the console.

## Debugging

The collector can accept a batch but reject single events in it, for example an event name without an underscore. Those are silent by default. Pass `debug: true` to log each one with its reason:

```ts
init({ endpoint, writeKey, debug: true });

track("hello");
// [web-analytics-sdk] the collector rejected hello: bad_envelope (name: String should match pattern '^[a-z][a-z0-9]*(_[a-z0-9]+)+$')
```

## More than one client

`init()` and `track()` use one default client. To manage clients yourself, for example one per collector, use `createClient`:

```ts
import { createClient } from "web-analytics-sdk";

const analytics = createClient({ endpoint, writeKey });
await analytics.track("csv_exported");
```

## Testing your app

Pass `memoryTransport()` and nothing goes over the network. It records every batch and answers like a collector that accepts everything:

```ts
import { createClient } from "web-analytics-sdk";
import { memoryTransport } from "web-analytics-sdk/testing";

const transport = memoryTransport();
const analytics = createClient({ endpoint: "https://collector.test", writeKey: "wk_test", transport });

await analytics.track("csv_exported", { row_count: 42 });
expect(transport.events[0]?.name).toBe("csv_exported");
```

To test failure handling, pass a function that answers differently: `memoryTransport(() => ({ status: 500, body: null }))`.

The SDK's own tests also run against the real stub collector (`test/stub.test.ts`), which needs [uv](https://docs.astral.sh/uv/).
