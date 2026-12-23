# The contract

Everything the SDKs and any collector agree on. The JSON Schema files are the source of truth; this page covers what a schema can't express.

| File | What it is |
| --- | --- |
| `event.schema.json` | One event (`AnalyticsEvent`), version 1 |
| `collector.schema.json` | The body of `POST {endpoint}/v1/batch` (`Batch`), its 200 response (`BatchResponse`) and the rejection reasons |

## Sending a batch

`POST {ANALYTICS_ENDPOINT}/v1/batch` with `Content-Type: application/json` and `X-Write-Key: <write key>`. 1 to 100 events and at most 500 KB per request: 512,000 bytes of request body in UTF-8. A sender with nothing queued sends nothing.

What the sender does with each answer:

| Status | Meaning | Sender does |
| --- | --- | --- |
| 200 | Batch handled | Removes the whole batch from its queue. In debug mode, logs each rejected event and its reason. |
| 400 | The body isn't a valid batch, including an empty `events` | Drops the batch and warns once. Resending can't fix it. |
| 401 | Bad write key | Stops sending, keeps events queued, warns once. |
| 413 | Over 100 events or 500 KB (512,000 bytes) | Splits the batch in half and sends each half. A single event that gets a 413 is dropped with a warning, since it can't be split. |
| 429 | Rate-limited | Resends after `Retry-After` seconds if present, otherwise with backoff. |
| 5xx, network error or timeout | Collector trouble | Resends with backoff: 1, 2, 4, 8 and 16 seconds plus jitter, then keeps the batch for the next page load or process start. |
| Any other status | Not part of the contract | Treated like a 400: drops the batch and warns once. |

A sender that has to drop events because its queue is full drops the oldest and reports how many in `events_dropped`, on every batch until one gets a 200.

Resending is always safe: the collector drops any event whose `event_id` it has already stored, so delivery is at least once and storage is exactly once.

## The 200 response

- Each event is judged on its own. One bad event never fails the batch.
- Every event is counted exactly once: `accepted + duplicates + rejected.length` equals the number of events sent. SDK tests can assert this.
- A rejected event is dropped by the sender, never resent: resending can't fix it. That includes a reason the sender doesn't recognize, since the collector may add reasons.

| Reason | When |
| --- | --- |
| `bad_envelope` | A field is missing, has the wrong type or breaks its pattern, or the event is over 32 KB (32,768 bytes of compact JSON in UTF-8) |
| `bad_timestamp` | `timestamp` isn't an ISO 8601 string with a time zone. Clock skew is never a rejection: the collector corrects it with `received_at - (sent_at - timestamp)`. |
| `bad_property` | A property is nested, has the wrong type, or isn't in the tracking plan for that event |
| `personal_data` | The collector's safety-net check found personal data, e.g. a string value containing an email address |
| `unknown_event` | The event's name isn't in the tracking plan |

## Rules worth knowing

- **Event names are `object_action`** and need at least one underscore. `signup` is invalid; use `signup_completed`.
- **Unknown fields are ignored within v1.** A newer SDK can add an optional field and an older collector still accepts the event. Breaking changes bump `schema_version` and the `/v1` path. `properties` is the exception: its keys and value types are always checked.
- **Personal data is kept out by the tracking plan, not by guessing.** Each event's allowed properties are listed in the plan, so a key nobody approved is rejected whatever it's called. The collector also runs an email check on string values, as a safety net for approved properties, like `search_query`, that happen to contain one. Rules based on key names were tried and dropped: they stripped harmless keys like `is_mobile` and missed others like `contact`.
- **Formats need a validator that checks them.** `uuid` and `date-time` are only enforced when formats are turned on: `ajv-formats` in JavaScript, `FormatChecker` in Python.
- **The `$id` URLs are identifiers, not links.** They don't load in a browser, so tools shouldn't try to fetch them.

`npm run test:schema` compiles these files with Ajv in strict mode and checks sample events against them.
